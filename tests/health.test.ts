import { createMemoryAgencyResults } from "../src";
import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  allowAllPolicy,
  createAgency,
  createAgentControlPlane,
  createMemoryAgencyStore,
  createMemoryAgentControlStore,
  createMemoryHandoffReplayStore,
  signAgentHandoff,
  verifyAgentHandoff,
  type AgencyStore,
} from "../src";
import { createAuthzenPolicyDecisionPoint } from "../src/authzen";
import {
  clearAgencyHealthLog,
  createAgencyHealthChecks,
  type AgencyHealthCheckName,
} from "../src/health";

beforeEach(() => clearAgencyHealthLog());
afterEach(() => clearAgencyHealthLog());

const input = {
  idempotencyKey: "fixture",
  action: "send_message",
  actor: {
    agentId: "agent-1",
    delegationId: "delegation-1",
    scopes: ["messages:send"],
    userId: "user-1",
  },
  effects: ["send"] as const,
  input: { body: "hello" },
  resource: { id: "thread-1", type: "thread" },
};

const run = async (name: AgencyHealthCheckName) => {
  const check = createAgencyHealthChecks({ graceMs: 0 }).find(
    (entry) => entry.name === name,
  );
  if (!check) throw new Error(`no check ${name}`);
  return check.check();
};

describe("agency health", () => {
  test("names its seven checks, all for the team", () => {
    const checks = createAgencyHealthChecks();
    expect(checks.map((check) => check.name)).toEqual([
      "agency_store",
      "agency_policy",
      "agency_events",
      "agency_control",
      "agency_delegations",
      "agency_handoff",
      "agency_revocation",
    ]);
    expect(checks.every((check) => check.describe?.audience === "team")).toBe(
      true,
    );
  });

  test("a request records the store, policy and event sink", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      emit: () => {},
      policy: allowAllPolicy(),
      store: Object.freeze(createMemoryAgencyStore()),
    });
    await agency.request(input);
    for (const name of [
      "agency_store",
      "agency_policy",
      "agency_events",
    ] as const)
      expect(await run(name)).toMatchObject({ status: "pass" });
    expect((await run("agency_store")).observed).toMatchObject({ failures: 0 });
  });

  test("refusals never count; a failing store does", async () => {
    const control = createAgentControlPlane({
      sources: [],
      store: createMemoryAgentControlStore(),
    });
    await control.revoke({
      activatedBy: "admin",
      agentId: "agent-1",
      reason: "x",
    });
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      control,
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    await expect(agency.request(input)).rejects.toThrow("Agent is disabled");
    expect((await run("agency_control")).observed).toMatchObject({
      failures: 0,
    });
    const memory = createMemoryAgencyStore();
    const broken: AgencyStore = {
      ...memory,
      commit: async () => {
        throw Object.assign(new Error('relation "actions" does not exist'), {
          code: "42P01",
        });
      },
    };
    await expect(
      createAgency({
        tenantId: "tenant",
        policyRevision: () => "v1",
        authorize: () => true,
        results: createMemoryAgencyResults(),
        policy: allowAllPolicy(),
        store: broken,
      }).request(input),
    ).rejects.toThrow();
    expect((await run("agency_store")).status).toBe("fail");
  });

  test("an AuthZEN endpoint that refuses the key fails at once", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: createAuthzenPolicyDecisionPoint({
        evaluationEndpoint: "https://pdp.example/access/v1/evaluation",
        fetch: async () => new Response(null, { status: 401 }),
      }),
      store: createMemoryAgencyStore(),
    });
    await expect(agency.request(input)).rejects.toThrow("(401)");
    expect(await run("agency_policy")).toMatchObject({
      message: "Policy evaluation failed: it refuses the app's credentials",
      status: "fail",
    });
  });

  test("an AuthZEN endpoint that never answers times out", async () => {
    const policy = createAuthzenPolicyDecisionPoint({
      evaluationEndpoint: "https://pdp.example/access/v1/evaluation",
      fetch: (_url, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener("abort", () =>
            reject(init.signal?.reason),
          ),
        ),
      timeoutMs: 20,
    });
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy,
      store: createMemoryAgencyStore(),
    });
    await expect(agency.request(input)).rejects.toThrow();
    expect(await run("agency_policy")).toMatchObject({
      message: expect.stringContaining("it doesn't answer in time"),
      status: "warn",
    });
  });

  test("a source that didn't revoke fails until a revoke there succeeds, however long", async () => {
    let offline = true;
    const control = createAgentControlPlane({
      sources: [
        { inventory: async () => [], name: "auth", revoke: async () => 1 },
        {
          inventory: async () => [],
          name: "wallet",
          revoke: async () => {
            if (offline) throw new Error("wallet offline");
            return 1;
          },
        },
      ],
      store: createMemoryAgentControlStore(),
    });
    expect(await run("agency_revocation")).toMatchObject({ status: "pass" });
    await control.revoke({
      activatedBy: "admin",
      agentId: "agent-1",
      reason: "x",
    });
    const failing = createAgencyHealthChecks({
      // A day later: the hour-long event window doesn't forget it.
      now: () => Date.now() + 24 * 60 * 60_000,
    }).find((check) => check.name === "agency_revocation");
    expect(await failing?.check()).toMatchObject({
      message: expect.stringContaining(
        "The wallet control source didn't revoke a disabled agent's access",
      ),
      observed: { unrevoked: ["wallet"] },
      status: "fail",
    });
    offline = false;
    await control.revoke({
      activatedBy: "admin",
      agentId: "agent-1",
      reason: "x",
    });
    expect(await run("agency_revocation")).toMatchObject({ status: "pass" });
  });

  test("a handoff that doesn't verify doesn't count; a failing replay store does", async () => {
    const claims = {
      action: "research",
      audience: "agent-b",
      delegationId: "delegation-1",
      expiresAt: Date.now() + 60_000,
      handoffId: "handoff-1",
      inputDigest: "digest-1",
      issuedAt: Date.now(),
      issuerAgentId: "agent-a",
      nonce: "nonce-1",
      scopes: ["web:read"],
      subjectAgentId: "agent-b",
      userId: "user-1",
    };
    const handoff = await signAgentHandoff({
      claims,
      key: "a-long-handoff-key",
      keyId: "key-1",
    });
    const replayStore = createMemoryHandoffReplayStore();
    await verifyAgentHandoff({
      expectedAudience: "agent-b",
      handoff,
      key: "a-long-handoff-key",
      replayStore,
    });
    await expect(
      verifyAgentHandoff({
        expectedAudience: "agent-b",
        handoff,
        key: "a-long-handoff-key",
        replayStore,
      }),
    ).rejects.toThrow("already been consumed");
    expect((await run("agency_handoff")).observed).toMatchObject({
      failures: 0,
    });
    for (let attempt = 0; attempt < 3; attempt += 1)
      await expect(
        verifyAgentHandoff({
          expectedAudience: "agent-b",
          handoff,
          key: "a-long-handoff-key",
          replayStore: {
            consume: async () => {
              throw new Error("connection refused");
            },
          },
        }),
      ).rejects.toThrow();
    expect((await run("agency_handoff")).status).toBe("fail");
  });
});
