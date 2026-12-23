import { AgencyRefusedError } from "./errors";
import { recordAgencyCall, watchAgencyCalls } from "./healthLog";
import { actionBinding, digest } from "./canonical";
import type {
  ActionApproval,
  ActionRejection,
  ActionReceipt,
  ActionRequest,
  ActionRequestInput,
  AgencyOptions,
  ExecutionLease,
  Money,
} from "./types";

import type { AgencyAccess, AgencyJournal, ActionReview } from "./types";
import { isDeepStrictEqual } from "node:util";

const copy = structuredClone;
function guard(
  v: unknown,
  message = "Invalid or unauthorized action",
): asserts v {
  if (!v) throw new AgencyRefusedError(message);
}
function text(v: unknown) {
  guard(
    typeof v === "string" &&
      v.trim() === v &&
      !!v &&
      v.length <= 1024 &&
      v.isWellFormed() &&
      !v.includes("\0"),
  );
}
function json<T>(v: T): T {
  const raw = JSON.stringify(v);
  guard(raw && Buffer.byteLength(raw) <= 8388608);
  const normalized = JSON.parse(raw);
  // Optional object fields may be omitted when persisted. Reject lossy values.
  function verify(x: unknown, y: unknown): void {
    if (x && typeof x === "object") {
      guard(y && typeof y === "object");
      if (Array.isArray(x)) {
        guard(Array.isArray(y) && x.length === Object.keys(x).length);
        x.forEach((e, i) => verify(e, y[i]));
        return;
      }
      guard(Object.getPrototypeOf(x) === Object.prototype);
      for (const [k, value] of Object.entries(x))
        if (value !== undefined)
          verify(value, (y as Record<string, unknown>)[k]);
    } else guard(Object.is(x, y));
  }
  verify(v, normalized);
  return normalized;
}
function pack(result: unknown) {
  const box = { value: result };
  const data = json(box);
  guard(
    result === undefined || isDeepStrictEqual(data, box),
    "Result must round-trip through JSON",
  );
  return data;
}
export const createAgency = ({
  control,
  delegations,
  defaultLeaseTtlMs = 60000,
  emit,
  now = Date.now,
  policy,
  store,
  tenantId,
  authorize,
  policyRevision,
  results,
}: AgencyOptions) => {
  text(tenantId);
  guard(
    Number.isSafeInteger(defaultLeaseTtlMs) &&
      defaultLeaseTtlMs > 0 &&
      [
        authorize,
        policyRevision,
        results?.save,
        results?.load,
        store?.commit,
        store?.read,
        store?.list,
        policy?.evaluate,
      ].every((f) => typeof f === "function"),
    "Agency requires scoped authorization, policy revision, protected results and journal storage",
  );
  const db = watchAgencyCalls("store", store, { prefix: "store." });
  const pdp = watchAgencyCalls("policy", policy, {
    prefix: "policy.",
    skip: (e) => e instanceof AgencyRefusedError,
  });
  const notify = async (e: import("./types").AgencyEvent) => {
    if (emit) await recordAgencyCall("events", "emit", () => emit(copy(e)));
  };
  const clock = () => {
    const n = now();
    guard(Number.isSafeInteger(n) && n >= 0);
    return n;
  };
  const permit = async (input: Omit<AgencyAccess, "tenantId">) =>
    guard((await authorize(copy({ ...input, tenantId }))) === true);
  const revision = async (a: ActionRequest) => {
    const r = await policyRevision(copy(a));
    text(r);
    return r;
  };
  const verify = async (row: AgencyJournal, id: string) => {
    guard(
      row.tenantId === tenantId &&
        row.action.actionId === id &&
        row.binding === (await digest(row.action)),
      "Action is not bound to the current request",
    );
    return row;
  };
  async function read(id: string) {
    text(id);
    const row = await db.read(tenantId, id);
    guard(row, "Unknown action");
    return verify(row, id);
  }
  async function write(row: AgencyJournal) {
    const previous = row.revision++;
    guard(
      await db.commit(json(row), previous),
      "Action changed or has already been consumed",
    );
  }
  async function active(a: ActionRequest) {
    await control?.assertActive(a.actor.agentId);
    const d = await delegations?.assertAllows(copy(a));
    const end = Math.min(a.expiresAt ?? Infinity, d?.expiresAt ?? Infinity);
    guard(end > clock(), "Action request has expired");
    return end;
  }
  async function decide(a: ActionRequest, approval?: ActionApproval) {
    const decision = copy(
      await pdp.evaluate(copy({ action: a, approval, now: clock() })),
    );
    guard(
      (decision.kind === "allow" || decision.kind === "deny") &&
        (decision.expiresAt === undefined ||
          Number.isSafeInteger(decision.expiresAt)),
    );
    await notify({ actionId: a.actionId, decision, type: "action.decided" });
    return decision;
  }
  async function request(raw: ActionRequestInput & { idempotencyKey: string }) {
    const input = json(copy(raw)),
      { agentId, userId } = input.actor;
    for (const v of [
      input.action,
      input.resource.id,
      input.resource.type,
      input.idempotencyKey,
      agentId,
      userId,
    ])
      text(v);
    guard(
      input.expiresAt === undefined || Number.isSafeInteger(input.expiresAt),
    );
    const actionId =
      "act_" +
      (await digest([tenantId, userId, agentId, input.idempotencyKey]));
    const action: ActionRequest = {
      ...input,
      actionId,
      createdAt: clock(),
      inputDigest: await digest(input.input ?? null),
    };
    await permit({ operation: "request", action });
    const end = await active(action);
    if (Number.isFinite(end)) action.expiresAt = end;
    const r = await revision(action);
    const row: AgencyJournal = {
      action,
      binding: await digest(action),
      tenantId,
      revision: 1,
      policyRevision: r,
      approvals: [],
      leases: [],
      reviews: [],
      needsApproval: false,
    };
    const inserted = await db.commit(row, 0);
    const saved = inserted ? row : await read(actionId);
    guard(
      isDeepStrictEqual(
        { ...action, createdAt: saved.action.createdAt },
        saved.action,
      ),
      "Idempotency key was already used for another action",
    );
    if (inserted) await notify({ action, type: "action.requested" });
    guard(!saved.rejection, "Action rejected");
    const decision = await decide(
      saved.action,
      saved.policyRevision === r ? saved.approval : undefined,
    );
    guard((await revision(saved.action)) === r, "Policy changed");
    return { action: copy(saved.action), decision };
  }
  async function approve(raw: {
    actionId: string;
    approvedBy: string;
    approvedUntil: number;
    conditions?: Record<string, unknown>;
    state?: unknown;
  }) {
    const p = json(copy(raw));
    text(p.approvedBy);
    const row = await read(p.actionId),
      { action } = row;
    guard(!row.rejection && !row.attempt, "Action has already been decided");
    const r = await revision(action);
    const approval: ActionApproval = {
      ...p,
      approvalId: "apr_" + crypto.randomUUID(),
      policyRevision: r,
      approvedAt: clock(),
      bindingDigest: await actionBinding(action),
    };
    await permit({
      operation: "approve",
      action,
      approval,
      policyRevision: r,
      priorReview: row.reviews.at(-1),
    });
    await active(action);
    guard(
      Number.isSafeInteger(p.approvedUntil) && p.approvedUntil > clock(),
      "Approval must expire in the future",
    );
    guard((await revision(action)) === r);
    if (
      row.approval &&
      row.policyRevision === r &&
      row.approval.approvedUntil > clock()
    ) {
      const old = row.approval;
      guard(
        isDeepStrictEqual(old, {
          ...approval,
          approvalId: old.approvalId,
          approvedAt: old.approvedAt,
        }),
        "Action has already been decided",
      );
      return old;
    }
    row.policyRevision = r;
    row.approval = approval;
    row.approvals.push(approval);
    row.needsApproval = false;
    row.leases = [];
    await write(row);
    await notify({ actionId: p.actionId, approval, type: "action.approved" });
    return approval;
  }
  async function reject(raw: {
    actionId: string;
    reason: string;
    rejectedBy: string;
    state?: unknown;
  }) {
    const p = json(copy(raw));
    text(p.reason);
    text(p.rejectedBy);
    const row = await read(p.actionId);
    guard(
      !row.approval && !row.rejection && !row.attempt && !row.completion,
      "Action has already been decided",
    );
    const rejection: ActionRejection = {
      ...p,
      rejectedAt: clock(),
      bindingDigest: await actionBinding(row.action),
      rejectionId: "rej_" + crypto.randomUUID(),
    };
    await permit({ operation: "reject", action: row.action, rejection });
    row.rejection = rejection;
    await write(row);
    await notify({ actionId: p.actionId, rejection, type: "action.rejected" });
    return rejection;
  }
  async function eligible(row: AgencyJournal, lease?: ExecutionLease) {
    const { action, approval } = row;
    if (row.rejection)
      throw new AgencyRefusedError("Action rejected: " + row.rejection.reason);
    guard(
      !row.needsApproval && row.policyRevision === (await revision(action)),
      "Fresh approval required",
    );
    const binding = await actionBinding(action);
    if (approval)
      guard(
        approval.policyRevision === row.policyRevision &&
          approval.bindingDigest === binding &&
          approval.approvedUntil > clock(),
        "Approval has expired or is not bound",
      );
    if (lease)
      guard(
        lease.policyRevision === row.policyRevision &&
          lease.bindingDigest === binding &&
          lease.approvalId === approval?.approvalId &&
          lease.expiresAt > clock(),
        "Execution lease has expired or changed",
      );
    const decision = await decide(action, approval);
    if (decision.kind !== "allow")
      throw new AgencyRefusedError("Action denied: " + decision.reason);
    const expiry = Math.min(
      await active(action),
      approval?.approvedUntil ?? Infinity,
      decision.expiresAt ?? Infinity,
      lease?.expiresAt ?? Infinity,
    );
    guard(
      (await revision(action)) === row.policyRevision && expiry > clock(),
      "Policy changed or expired",
    );
    return { binding, expiry };
  }
  async function issueLease(actionId: string) {
    const row = await read(actionId);
    await permit({ operation: "issue", action: row.action });
    guard(!row.attempt, "Action requires reviewed resolution");
    const { binding, expiry } = await eligible(row),
      issuedAt = clock();
    const lease: ExecutionLease = {
      actionId,
      bindingDigest: binding,
      policyRevision: row.policyRevision,
      approvalId: row.approval?.approvalId,
      expiresAt: Math.min(issuedAt + defaultLeaseTtlMs, expiry),
      issuedAt,
      leaseId: "lease_" + crypto.randomUUID(),
      maximumUses: 1,
      replay: !!row.completion,
    };
    guard(Number.isSafeInteger(lease.expiresAt) && lease.expiresAt > issuedAt);
    row.leases = row.leases.filter(
      (l) => l.expiresAt > issuedAt && l.consumedAt === undefined,
    );
    guard(row.leases.length < 64, "Too many outstanding leases");
    row.leases.push(lease);
    await write(row);
    await notify({ actionId, lease, type: "action.lease-issued" });
    return lease;
  }
  async function complete(row: AgencyJournal, value: unknown) {
    const attempt = row.attempt;
    guard(attempt);
    const key = "agency/" + crypto.randomUUID(),
      box = pack(value),
      resultDigest = await digest(box);
    await results.save(key, copy(box));
    guard(
      isDeepStrictEqual(await results.load(key), box),
      "Protected result was not confirmed",
    );
    const receipt: ActionReceipt = {
      ...attempt,
      actionId: row.action.actionId,
      completedAt: clock(),
      status: "succeeded",
      receiptId: "rcpt_" + crypto.randomUUID(),
      resultDigest,
    };
    row.completion = { receipt, key };
    delete row.attempt;
    await write(row);
    await notify({
      type: "action.completed",
      actionId: row.action.actionId,
      receipt,
    });
    return receipt;
  }
  async function execute<Result>({
    actionId,
    executor,
    leaseId,
    run,
    costs,
  }: {
    actionId: string;
    executor: string;
    leaseId: string;
    run: () => Result | Promise<Result>;
    costs?: readonly Money[];
  }) {
    text(executor);
    text(leaseId);
    const row = await read(actionId),
      lease = row.leases.find((l) => l.leaseId === leaseId);
    guard(
      lease &&
        lease.consumedAt === undefined &&
        !row.attempt &&
        !!lease.replay === !!row.completion,
      "Execution lease has already been consumed",
    );
    const access = {
      operation: row.completion ? ("replay" as const) : ("execute" as const),
      action: row.action,
      executor,
      leaseId,
    };
    await permit(access);
    if (row.completion)
      guard(
        executor === row.completion.receipt.executor &&
          isDeepStrictEqual(
            json({ costs }),
            json({ costs: row.completion.receipt.costs }),
          ),
        "Execution lease has already been consumed",
      );
    const { expiry } = await eligible(row, lease);
    const startedAt = clock();
    guard(startedAt < expiry);
    lease.consumedAt = startedAt;
    if (!row.completion)
      row.attempt = { executor, leaseId, startedAt, costs: copy(costs) };
    await write(row);
    if (row.completion) {
      const { key, receipt } = row.completion;
      const box = copy(await results.load(key)) as { value: Result };
      guard(
        box &&
          (await digest(box)) === receipt.resultDigest &&
          isDeepStrictEqual(pack(box.value), box),
        "Protected result unavailable",
      );
      await permit(access);
      await eligible(row, lease);
      return { receipt, result: box.value };
    }
    // The journal is now fenced even if the worker dies before the handler returns.
    await permit(access);
    const final = await eligible(row, lease);
    guard(
      (await read(actionId)).revision === row.revision &&
        clock() < Math.min(expiry, final.expiry),
      "Stale dispatch",
    );
    const result = await run();
    const receipt = await complete(row, result);
    return { receipt, result };
  }
  async function review(
    actionId: string,
    raw: ActionReview & { result?: unknown },
  ) {
    const { result, ...r } = copy(raw);
    text(r.operator);
    text(r.reason);
    text(r.evidence);
    text(r.leaseId);
    const row = await read(actionId);
    guard(
      row.attempt &&
        row.attempt.leaseId === r.leaseId &&
        ["confirm", "no-effect"].includes(r.decision),
    );
    if (r.decision === "confirm")
      guard(Object.hasOwn(raw, "result"), "Verified result required");
    else guard(!Object.hasOwn(raw, "result"));
    await permit({
      operation: "review",
      review: r,
      action: row.action,
      executor: row.attempt.executor,
      leaseId: r.leaseId,
      resultDigest:
        r.decision === "confirm" ? await digest(pack(result)) : undefined,
    });
    row.reviews.push({ ...r, at: clock() });
    if (r.decision === "confirm") return complete(row, result);
    delete row.attempt;
    delete row.approval;
    row.leases = [];
    row.needsApproval = true;
    await write(row);
  }
  async function inspect(agentId?: string) {
    if (agentId !== undefined) text(agentId);
    await permit({ operation: "inspect", agentId });
    const rows = await db.list(tenantId, agentId);
    for (const row of rows) {
      await verify(row, row.action.actionId);
      await permit({ operation: "inspect", agentId, action: row.action });
    }
    return {
      actions: rows.map((r) => r.action),
      approvals: rows.flatMap((r) => (r.approval ? [r.approval] : [])),
      approvalHistory: rows.flatMap((r) => r.approvals),
      leases: rows.flatMap((r) => r.leases),
      receipts: rows.flatMap((r) =>
        r.completion ? [r.completion.receipt] : [],
      ),
      rejections: rows.flatMap((r) => (r.rejection ? [r.rejection] : [])),
      pending: rows.flatMap((r) =>
        r.attempt ? [{ actionId: r.action.actionId, ...r.attempt }] : [],
      ),
      reviews: rows.flatMap((r) =>
        r.reviews.map((v) => ({ ...v, actionId: r.action.actionId })),
      ),
    };
  }
  // Exact lease supervision.
  /** Live check for the issuing tenant, including in-flight work. Never extends a lease. */
  async function checkLease(
    expectedTenant: string,
    actionId: string,
    leaseId: string,
    executor: string,
  ) {
    text(executor);
    guard(tenantId === expectedTenant);
    const row = await read(actionId),
      lease = row.leases.find((l) => l.leaseId === leaseId);
    guard(
      lease &&
        !lease.replay &&
        !row.completion &&
        (row.attempt
          ? row.attempt.leaseId === leaseId && row.attempt.executor === executor
          : lease.consumedAt === undefined),
    );
    await permit({
      operation: "execute",
      action: row.action,
      executor,
      leaseId,
    });
    const { expiry } = await eligible(row, lease);
    guard((await read(actionId)).revision === row.revision && clock() < expiry);
    return expiry;
  }
  /** Read one outcome without issuing a replay lease or disclosing the result. */
  async function inspectAttempt(
    expectedTenant: string,
    actionId: string,
    leaseId: string,
  ) {
    guard(expectedTenant === tenantId);
    text(leaseId);
    const row = await read(actionId);
    await permit({ operation: "inspect", action: row.action, leaseId });
    const receipt = row.completion?.receipt;
    if (receipt?.leaseId === leaseId) {
      const box = copy(await results.load(row.completion!.key));
      guard(
        (await digest(box)) === receipt.resultDigest,
        "Protected result unavailable",
      );
    }
    return copy({
      action: row.action,
      receipt: receipt?.leaseId === leaseId ? receipt : undefined,
      pending: row.attempt?.leaseId === leaseId ? row.attempt : undefined,
      review: row.reviews.find((r) => r.leaseId === leaseId),
      unused: row.leases.some(
        (l) => l.leaseId === leaseId && l.consumedAt === undefined,
      ),
    });
  }
  async function getAction(id: string) {
    const { action } = await read(id);
    await permit({ operation: "inspect", action });
    return action;
  }
  return {
    approve,
    checkLease,
    inspectAttempt,
    execute,
    getAction,
    inspect,
    issueLease,
    reject,
    request,
    review,
  };
};
export type Agency = ReturnType<typeof createAgency>;
