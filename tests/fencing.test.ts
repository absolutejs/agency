import { expect, test } from "bun:test";
import { SQL } from "bun";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  createAgency,
  createMemoryAgencyStore,
  allowAllPolicy,
  createMemoryAgencyResults,
  agencyPostgresSchemaSql,
  createPostgresAgencyStore,
  createDrizzleAgencyStore,
  type AgencyStore,
} from "../src";
const input = {
  idempotencyKey: "business",
  actor: { agentId: "a", userId: "u", scopes: ["send"] },
  resource: { id: "object", type: "mail" },
  action: "send",
  effects: ["send"],
};
const options = () => ({
  tenantId: "t",
  policyRevision: () => "v1",
  authorize: () => true,
  results: createMemoryAgencyResults(),
  store: createMemoryAgencyStore(),
  policy: allowAllPolicy(),
});
const review = { operator: "op", reason: "checked", evidence: "ref" };
async function exercise(store: AgencyStore) {
  const config = { ...options(), store };
  const a = createAgency(config),
    b = createAgency(config);
  const {
    action: { actionId },
  } = await a.request(input);
  const other = createAgency({ ...config, tenantId: "b" });
  expect((await other.request(input)).action.actionId).not.toBe(actionId);
  await expect(other.issueLease(actionId)).rejects.toThrow();
  const l = await a.issueLease(actionId),
    l2 = await b.issueLease(actionId);
  let calls = 0;
  const run = () => ({ sent: ++calls });
  const attempts = await Promise.allSettled([
    a.execute({ ...l, executor: "worker", run }),
    b.execute({ ...l2, executor: "worker", run }),
  ]);
  expect(attempts.filter((x) => x.status === "fulfilled")).toHaveLength(1);
  expect(
    (
      await b.execute({
        ...(await b.issueLease(actionId)),
        executor: "worker",
        run,
      })
    ).result,
  ).toEqual({ sent: 1 });
  expect(calls).toBe(1);
  const failStore = {
    ...store,
    commit: async (row: Parameters<AgencyStore["commit"]>[0], n: number) => {
      if (row.completion) throw Error("offline");
      return store.commit(row, n);
    },
  };
  const crash = createAgency({ ...config, store: failStore });
  const id = (await crash.request({ ...input, idempotencyKey: "two" })).action
    .actionId;
  const lease = await crash.issueLease(id);
  await expect(
    crash.execute({ ...lease, executor: "worker", run }),
  ).rejects.toThrow();
  await expect(b.issueLease(id)).rejects.toThrow("review");
  await b.review(id, {
    ...review,
    decision: "confirm",
    leaseId: lease.leaseId,
    result: { sent: 2 },
  });
  expect(
    (await b.execute({ ...(await b.issueLease(id)), executor: "worker", run }))
      .result,
  ).toEqual({ sent: 2 });
  expect(calls).toBe(2);
}
test("cross-lease fence, separate tenants and restart recovery", () =>
  exercise(createMemoryAgencyStore()));
test("no effect requires fresh approval and fences old lease", async () => {
  const a = createAgency(options()),
    {
      action: { actionId },
    } = await a.request(input);
  const l = await a.issueLease(actionId);
  await expect(
    a.execute({
      ...l,
      executor: "w",
      run: () => {
        throw Error("uncertain");
      },
    }),
  ).rejects.toThrow();
  await a.review(actionId, {
    ...review,
    leaseId: l.leaseId,
    decision: "no-effect",
  });
  await expect(a.issueLease(actionId)).rejects.toThrow();
  await a.approve({
    actionId,
    approvedBy: "u",
    approvedUntil: Date.now() + 10000,
  });
  await expect(
    a.execute({ ...l, executor: "w", run: () => 1 }),
  ).rejects.toThrow();
  expect(
    (
      await a.execute({
        ...(await a.issueLease(actionId)),
        executor: "w",
        run: () => 1,
      })
    ).result,
  ).toBe(1);
});
test("live denial, revision change and rejection block outstanding leases", async () => {
  for (const mode of ["reject", "deny", "revision", "host"]) {
    let changed = false,
      calls = 0;
    const a = createAgency({
      ...options(),
      authorize: () => !changed || mode !== "host",
      policyRevision: () => (changed && mode === "revision" ? "v2" : "v1"),
      policy: {
        evaluate: ({ now }) =>
          changed && mode === "deny"
            ? {
                decisionId: "id",
                evaluatedAt: now,
                kind: "deny",
                reason: "blocked",
                requestable: false,
              }
            : { kind: "allow", decisionId: "ok", evaluatedAt: now },
      },
    });
    const {
        action: { actionId },
      } = await a.request(input),
      l = await a.issueLease(actionId);
    changed = true;
    if (mode === "reject")
      await a.reject({ actionId, rejectedBy: "u", reason: "stop" });
    await expect(
      a.execute({ ...l, executor: "w", run: () => ++calls }),
    ).rejects.toThrow();
    expect(calls).toBe(0);
    if (mode === "revision")
      await expect(a.issueLease(actionId)).rejects.toThrow();
    if (mode === "host") await expect(a.inspect()).rejects.toThrow();
  }
});
const url = process.env.AGENCY_TEST_DATABASE_URL;
test.skipIf(!url)("PostgreSQL and Drizzle claims and restart", async () => {
  const db = new SQL(url!);
  try {
    await db
      .unsafe(agencyPostgresSchemaSql() + agencyPostgresSchemaSql("orm"))
      .simple();
    await exercise(
      createPostgresAgencyStore({
        client: {
          async query<Row>(s: string, args: readonly unknown[] = []) {
            const rows = (await db.unsafe(s, [...args])) as Row[];
            return { rows, rowCount: rows.length };
          },
        },
      }),
    );
    await exercise(
      createDrizzleAgencyStore(drizzle({ client: db }), { namespace: "orm" }),
    );
  } finally {
    await db.close();
  }
});

test("changed or missing protected output never reruns the action", async () => {
  const o = options(),
    a = createAgency(o);
  const {
    action: { actionId },
  } = await a.request(input);
  let calls = 0;
  const run = () => ({ sent: ++calls });
  await a.execute({ ...(await a.issueLease(actionId)), executor: "w", run });
  o.results.load = async () => ({ value: { sent: 2 } });
  await expect(
    a.execute({ ...(await a.issueLease(actionId)), executor: "w", run }),
  ).rejects.toThrow();
  expect(calls).toBe(1);
});

test("live permission and exact receipt inspection survive a restart", async () => {
  let revision = "one";
  const o = { ...options(), policyRevision: () => revision };
  const a = createAgency(o),
    b = createAgency(o);
  const {
    action: { actionId },
  } = await a.request(input);
  const l = await a.issueLease(actionId);
  const check = () => b.checkLease("t", actionId, l.leaseId, "worker");
  expect(await check()).toBe(l.expiresAt);
  await expect(
    b.checkLease("other", actionId, l.leaseId, "worker"),
  ).rejects.toThrow();
  const { receipt } = await a.execute({
    ...l,
    executor: "worker",
    run: async () => {
      await check();
      revision = "two";
      await expect(check()).rejects.toThrow();
      return "result";
    },
  });
  expect((await b.inspectAttempt("t", actionId, l.leaseId)).receipt).toEqual(
    receipt,
  );
  await expect(check()).rejects.toThrow();
  o.results.load = async () => ({ value: "wrong" });
  await expect(b.inspectAttempt("t", actionId, l.leaseId)).rejects.toThrow();
});
test.skipIf(!url)(
  "PostgreSQL protected objects are immutable, tenant scoped and context bound",
  async () => {
    const { agencyResultsSql, createPostgresAgencyResults } =
      await import("../src");
    const db = new SQL(url!);
    try {
      await db
        .unsafe(
          "CREATE SCHEMA IF NOT EXISTS protectedtest;" +
            agencyResultsSql("protectedtest"),
        )
        .simple();
      const objects = new Map<string, unknown>();
      const store = (tenantId: string) =>
        createPostgresAgencyResults({
          tenantId,
          namespace: "protectedtest",
          client: {
            async query<Row>(s: string, args: readonly unknown[] = []) {
              const rows = (await db.unsafe(s, [...args])) as Row[];
              return { rows, rowCount: rows.length };
            },
          },
          codec: {
            async seal(context, value) {
              const id = crypto.randomUUID();
              objects.set(context + id, value);
              return id;
            },
            async open(context, id) {
              if (!objects.has(context + id)) throw Error();
              return objects.get(context + id);
            },
          },
        });
      await store("a").save("key", { x: "private" });
      expect(await store("a").load("key")).toEqual({ x: "private" });
      await expect(store("a").save("key", {})).rejects.toThrow();
      await expect(store("b").load("key")).rejects.toThrow();
      await db.unsafe(
        "UPDATE protectedtest.protected_results SET object_key='other'",
      );
      await expect(store("a").load("other")).rejects.toThrow();
    } finally {
      await db.close();
    }
  },
);
