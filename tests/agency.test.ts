import { createMemoryAgencyResults } from "../src";
import { describe, expect, test } from "bun:test";
import {
  AgencyRefusedError,
  allowAllPolicy,
  createAgency,
  createMemoryAgencyStore,
  type PolicyDecisionPoint,
} from "../src";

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
  input: { body: "hello", recipient: "person@example.com" },
  resource: { id: "person@example.com", type: "recipient" },
};

describe("agency enforcement", () => {
  test("reuses an idempotent request and identical approval", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    const keyedInput = { ...input, idempotencyKey: "send-message-1" };
    const first = await agency.request(keyedInput);
    const second = await agency.request(keyedInput);
    expect(second.action).toEqual(first.action);

    const approved = await agency.approve({
      actionId: first.action.actionId,
      approvedBy: "user-1",
      approvedUntil: Date.now() + 60_000,
      conditions: { source: "member" },
    });
    const retried = await agency.approve({
      actionId: first.action.actionId,
      approvedBy: "user-1",
      approvedUntil: approved.approvedUntil,
      conditions: { source: "member" },
    });
    expect(retried).toEqual(approved);
  });

  test("rejects reuse of an idempotency key for a different action", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    await agency.request({ ...input, idempotencyKey: "send-message-1" });
    await expect(
      agency.request({
        ...input,
        idempotencyKey: "send-message-1",
        input: { body: "different", recipient: "person@example.com" },
      }),
    ).rejects.toThrow("Idempotency key was already used");
  });

  test("issues a single-use lease and records a receipt", async () => {
    const store = createMemoryAgencyStore();
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store,
    });
    const { action, decision } = await agency.request(input);
    expect(decision.kind).toBe("allow");
    const lease = await agency.issueLease(action.actionId);
    const executed = await agency.execute({
      executor: "mcp:messages/send",
      actionId: lease.actionId,
      leaseId: lease.leaseId,
      run: () => ({ messageId: "message-1" }),
    });
    expect(executed.receipt.status).toBe("succeeded");
    await expect(
      agency.execute({
        executor: "again",
        actionId: lease.actionId,
        leaseId: lease.leaseId,
        run: () => true,
      }),
    ).rejects.toThrow("already been consumed");
  });

  test("refusals are AgencyRefusedError; the action's own error passes through", async () => {
    const store = createMemoryAgencyStore();
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store,
    });
    const { action } = await agency.request(input);
    const lease = await agency.issueLease(action.actionId);
    const own = new Error("mail server down");
    const thrown = await agency
      .execute({
        executor: "mcp:messages/send",
        actionId: lease.actionId,
        leaseId: lease.leaseId,
        run: () => {
          throw own;
        },
      })
      .catch((error: unknown) => error);
    expect(thrown).toBe(own);
    const refused = await agency
      .execute({
        executor: "again",
        actionId: lease.actionId,
        leaseId: lease.leaseId,
        run: () => true,
      })
      .catch((error: unknown) => error);
    expect(refused).toBeInstanceOf(AgencyRefusedError);
    expect(refused).toMatchObject({
      code: "agency-refused",
      message: "Execution lease has already been consumed",
      name: "AgencyRefusedError",
    });
    await expect(agency.issueLease("act_missing")).rejects.toBeInstanceOf(
      AgencyRefusedError,
    );
  });

  test("requires an exact-bound approval and re-evaluates policy", async () => {
    const policy: PolicyDecisionPoint = {
      evaluate: ({ approval, now }) =>
        approval === undefined
          ? {
              decisionId: "denied-1",
              evaluatedAt: now,
              kind: "deny",
              prerequisites: [
                {
                  kind: "approval",
                  prerequisiteId: "owner",
                  title: "Owner approval",
                },
              ],
              reason: "approval_required",
              requestable: true,
            }
          : {
              decisionId: "allowed-1",
              evaluatedAt: now,
              kind: "allow",
            },
    };
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy,
      store: createMemoryAgencyStore(),
    });
    const { action, decision } = await agency.request(input);
    expect(decision.kind).toBe("deny");
    await agency.approve({
      actionId: action.actionId,
      approvedBy: "user-1",
      approvedUntil: Date.now() + 60_000,
    });
    expect((await agency.issueLease(action.actionId)).maximumUses).toBe(1);
  });

  test("allows only one concurrent approval decision", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    const { action } = await agency.request(input);
    const decisions = await Promise.allSettled([
      agency.approve({
        actionId: action.actionId,
        approvedBy: "operator-1",
        approvedUntil: Date.now() + 60_000,
      }),
      agency.approve({
        actionId: action.actionId,
        approvedBy: "operator-2",
        approvedUntil: Date.now() + 60_000,
      }),
    ]);

    expect(
      decisions.filter(({ status }) => status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      decisions.filter(({ status }) => status === "rejected"),
    ).toHaveLength(1);
  });

  test("makes approval versus rejection terminal and first-writer-wins", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    const { action } = await agency.request(input);
    const decisions = await Promise.allSettled([
      agency.approve({
        actionId: action.actionId,
        approvedBy: "operator-1",
        approvedUntil: Date.now() + 60_000,
      }),
      agency.reject({
        actionId: action.actionId,
        reason: "Recipient is outside the approved account.",
        rejectedBy: "operator-2",
      }),
    ]);

    expect(
      decisions.filter(({ status }) => status === "fulfilled"),
    ).toHaveLength(1);
    expect(
      decisions.filter(({ status }) => status === "rejected"),
    ).toHaveLength(1);
    const state = await agency.inspect("agent-1");
    expect(state.approvals.length + state.rejections.length).toBe(1);
  });

  test("binds a terminal rejection and never issues an execution lease", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    const { action } = await agency.request(input);
    const rejection = await agency.reject({
      actionId: action.actionId,
      reason: "The requested effect is unsafe.",
      rejectedBy: "operator-1",
    });

    expect(rejection.bindingDigest).toHaveLength(64);
    await expect(agency.issueLease(action.actionId)).rejects.toThrow(
      "Action rejected: The requested effect is unsafe.",
    );
    await expect(
      agency.approve({
        actionId: action.actionId,
        approvedBy: "operator-2",
        approvedUntil: Date.now() + 60_000,
      }),
    ).rejects.toThrow("already been decided");
    expect((await agency.inspect("agent-1")).rejections).toEqual([rejection]);
  });

  test("holds unconfirmed executions without a terminal receipt", async () => {
    const agency = createAgency({
      tenantId: "tenant",
      policyRevision: () => "v1",
      authorize: () => true,
      results: createMemoryAgencyResults(),
      policy: allowAllPolicy(),
      store: createMemoryAgencyStore(),
    });
    const { action } = await agency.request(input);
    const lease = await agency.issueLease(action.actionId);
    await expect(
      agency.execute({
        executor: "test",
        actionId: lease.actionId,
        leaseId: lease.leaseId,
        run: () => {
          throw new Error("provider failed");
        },
      }),
    ).rejects.toThrow("provider failed");
    const ledger = await agency.inspect("agent-1");
    expect(ledger.receipts).toHaveLength(0);
    expect(ledger.pending).toHaveLength(1);
  });
});
