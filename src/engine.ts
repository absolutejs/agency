import { AgencyRefusedError } from "./errors";
import { actionBinding, canonicalJson, digest } from "./canonical";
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

const DEFAULT_LEASE_TTL_MS = 60_000;

const required = <Value>(value: Value | undefined, message: string): Value => {
  if (value === undefined) throw new AgencyRefusedError(message);

  return value;
};

const sameActionRequest = (left: ActionRequest, right: ActionRequest) =>
  canonicalJson({
    ...left,
    createdAt: undefined,
  }) ===
  canonicalJson({
    ...right,
    createdAt: undefined,
  });

const sameApproval = (existing: ActionApproval, proposed: ActionApproval) =>
  existing.approvedBy === proposed.approvedBy &&
  existing.bindingDigest === proposed.bindingDigest &&
  canonicalJson(existing.conditions) === canonicalJson(proposed.conditions) &&
  canonicalJson(existing.state) === canonicalJson(proposed.state);

export const createAgency = ({
  control,
  delegations,
  defaultLeaseTtlMs = DEFAULT_LEASE_TTL_MS,
  emit,
  now = Date.now,
  policy,
  store,
}: AgencyOptions) => {
  const decide = async (action: ActionRequest, approval?: ActionApproval) => {
    const decision = await policy.evaluate({ action, approval, now: now() });
    await emit?.({
      actionId: action.actionId,
      decision,
      type: "action.decided",
    });

    return decision;
  };

  const request = async (input: ActionRequestInput) => {
    await control?.assertActive(input.actor.agentId);
    const delegation = await delegations?.assertAllows(input);
    const createdAt = now();
    const delegatedExpiry = Math.min(
      input.expiresAt ?? Number.POSITIVE_INFINITY,
      delegation?.expiresAt ?? Number.POSITIVE_INFINITY,
    );
    const actionId = input.idempotencyKey
      ? `act_${await digest({
          actorId: input.actor.agentId,
          idempotencyKey: input.idempotencyKey,
        })}`
      : `act_${crypto.randomUUID()}`;
    const action: ActionRequest = {
      ...input,
      ...(Number.isFinite(delegatedExpiry)
        ? { expiresAt: delegatedExpiry }
        : {}),
      actionId,
      createdAt,
      inputDigest: await digest(input.input ?? null),
    };
    await store.saveAction(action);
    const persisted = required(
      await store.getAction(actionId),
      "Action was not persisted",
    );
    if (!sameActionRequest(persisted, action))
      throw new AgencyRefusedError(
        "Idempotency key was already used for another action",
      );
    if (persisted.createdAt !== action.createdAt) {
      return { action: persisted, decision: await decide(persisted) };
    }
    await emit?.({ action, type: "action.requested" });

    return { action, decision: await decide(action) };
  };

  const approve = async ({
    actionId,
    approvedBy,
    approvedUntil,
    conditions,
    state,
  }: {
    actionId: string;
    approvedBy: string;
    approvedUntil: number;
    conditions?: Record<string, unknown>;
    state?: unknown;
  }) => {
    const action = required(await store.getAction(actionId), "Unknown action");
    if ((await store.getRejection(actionId)) !== undefined)
      throw new AgencyRefusedError("Action has already been decided");
    const approvedAt = now();
    if (approvedUntil <= approvedAt)
      throw new AgencyRefusedError("Approval must expire in the future");
    const approval: ActionApproval = {
      actionId,
      approvalId: `apr_${crypto.randomUUID()}`,
      approvedAt,
      approvedBy,
      approvedUntil,
      bindingDigest: await actionBinding(action),
      conditions,
      state,
    };
    if (!(await store.saveApproval(approval))) {
      const existing = await store.getApproval(actionId);
      if (existing !== undefined && sameApproval(existing, approval))
        return existing;
      throw new AgencyRefusedError("Action has already been decided");
    }
    await emit?.({ actionId, approval, type: "action.approved" });

    return approval;
  };

  const reject = async ({
    actionId,
    reason,
    rejectedBy,
    state,
  }: {
    actionId: string;
    reason: string;
    rejectedBy: string;
    state?: unknown;
  }) => {
    const action = required(await store.getAction(actionId), "Unknown action");
    if (reason.trim() === "")
      throw new AgencyRefusedError("Rejection reason is required");
    const rejection: ActionRejection = {
      actionId,
      bindingDigest: await actionBinding(action),
      reason: reason.trim(),
      rejectedAt: now(),
      rejectedBy,
      rejectionId: `rej_${crypto.randomUUID()}`,
      state,
    };
    if (!(await store.saveRejection(rejection)))
      throw new AgencyRefusedError("Action has already been decided");
    await emit?.({ actionId, rejection, type: "action.rejected" });

    return rejection;
  };

  const issueLease = async (actionId: string) => {
    const action = required(await store.getAction(actionId), "Unknown action");
    const rejection = await store.getRejection(actionId);
    if (rejection !== undefined) {
      if (rejection.bindingDigest !== (await actionBinding(action)))
        throw new AgencyRefusedError(
          "Rejection is not bound to the current action",
        );
      throw new AgencyRefusedError(`Action rejected: ${rejection.reason}`);
    }
    await control?.assertActive(action.actor.agentId);
    const delegation = await delegations?.assertAllows(action);
    const approval = await store.getApproval(actionId);
    const currentTime = now();
    if (action.expiresAt !== undefined && action.expiresAt <= currentTime) {
      throw new AgencyRefusedError("Action request has expired");
    }
    if (approval !== undefined) {
      if (approval.approvedUntil <= currentTime)
        throw new AgencyRefusedError("Approval has expired");
      if (approval.bindingDigest !== (await actionBinding(action))) {
        throw new AgencyRefusedError(
          "Approval is not bound to the current action",
        );
      }
    }
    const decision = await decide(action, approval);
    if (decision.kind !== "allow")
      throw new AgencyRefusedError(`Action denied: ${decision.reason}`);
    const issuedAt = now();
    const lease: ExecutionLease = {
      actionId,
      bindingDigest: await actionBinding(action),
      expiresAt: Math.min(
        issuedAt + defaultLeaseTtlMs,
        action.expiresAt ?? Number.POSITIVE_INFINITY,
        delegation?.expiresAt ?? Number.POSITIVE_INFINITY,
        approval?.approvedUntil ?? Number.POSITIVE_INFINITY,
        decision.expiresAt ?? Number.POSITIVE_INFINITY,
      ),
      issuedAt,
      leaseId: `lease_${crypto.randomUUID()}`,
      maximumUses: 1,
    };
    await store.saveLease(lease);
    await emit?.({ actionId, lease, type: "action.lease-issued" });

    return lease;
  };

  const execute = async <Result>({
    costs,
    executor,
    leaseId,
    run,
  }: {
    costs?: ReadonlyArray<Money>;
    executor: string;
    leaseId: string;
    run: () => Promise<Result> | Result;
  }) => {
    const lease = required(
      await store.getLease(leaseId),
      "Unknown execution lease",
    );
    const action = required(
      await store.getAction(lease.actionId),
      "Unknown action",
    );
    await control?.assertActive(action.actor.agentId);
    await delegations?.assertAllows(action);
    const startedAt = now();
    if (lease.expiresAt <= startedAt)
      throw new AgencyRefusedError("Execution lease has expired");
    if (lease.bindingDigest !== (await actionBinding(action))) {
      throw new AgencyRefusedError(
        "Execution lease is not bound to the current action",
      );
    }
    if (!(await store.consumeLease(leaseId, startedAt))) {
      throw new AgencyRefusedError("Execution lease has already been consumed");
    }
    let result: Result;
    let receipt: ActionReceipt;
    try {
      result = await run();
      receipt = {
        actionId: action.actionId,
        completedAt: now(),
        costs,
        executor,
        leaseId,
        receiptId: `rcpt_${crypto.randomUUID()}`,
        resultDigest: await digest(result),
        startedAt,
        status: "succeeded",
      };
    } catch (error) {
      receipt = {
        actionId: action.actionId,
        completedAt: now(),
        costs,
        error: error instanceof Error ? error.message : "Action failed",
        executor,
        leaseId,
        receiptId: `rcpt_${crypto.randomUUID()}`,
        startedAt,
        status: "failed",
      };
      await store.saveReceipt(receipt);
      await emit?.({
        actionId: action.actionId,
        receipt,
        type: "action.completed",
      });
      throw error;
    }
    await store.saveReceipt(receipt);
    await emit?.({
      actionId: action.actionId,
      receipt,
      type: "action.completed",
    });

    return { receipt, result };
  };

  const inspect = async (actorId?: string) => ({
    actions: await store.listActions(actorId),
    approvals: await store.listApprovals(actorId),
    leases: await store.listLeases(actorId),
    receipts: await store.listReceipts(actorId),
    rejections: await store.listRejections(actorId),
  });

  return { approve, execute, inspect, issueLease, reject, request };
};

export type Agency = ReturnType<typeof createAgency>;
