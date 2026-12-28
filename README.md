# @absolutejs/agency

Provider-neutral action authorization for AI agents.

Authentication says which agent is acting and on whose behalf. Agency decides
whether that exact action may happen now, coordinates prerequisites such as
human approval or terminal human rejection, issues a short-lived single-use
execution lease, and records a receipt after execution.

```ts
import { createAgency, createMemoryAgencyStore } from "@absolutejs/agency";

const agency = createAgency({
  tenantId: verifiedTenantId,
  authorize: authorizeOperation,
  policyRevision: currentPolicyDigest,
  results: protectedResults,
  policy: yourPolicyDecisionPoint,
  store: createMemoryAgencyStore(),
});

const { action, decision } = await agency.request({
  action: "send_email",
  idempotencyKey: verifiedMessageId,
  actor: {
    agentId: "sales-agent",
    delegationId: "delegation-123",
    scopes: ["email:send"],
    userId: "user-123",
  },
  effects: ["send", "external-network"],
  input: { subject: "Hello", to: "buyer@example.com" },
  resource: { id: "buyer@example.com", type: "email_recipient" },
});

if (decision.kind === "allow") {
  const lease = await agency.issueLease(action.actionId);
  const { receipt } = await agency.execute({
    executor: "email-provider",
    actionId: action.actionId,
    leaseId: lease.leaseId,
    run: () => email.send(action.input),
  });
}

if (decision.kind === "deny" && decision.requestable) {
  await agency.reject({
    actionId: action.actionId,
    reason: "The recipient is outside the approved customer account.",
    rejectedBy: "operator-123",
  });
}
```

The core contract is deliberately provider-neutral. `@absolutejs/agency/authzen`
contains adapters for the OpenID AuthZEN Authorization API, its Access Request
and Approval Profile (AARP), and MCP tool mappings compatible with the COAZ
profile direction.

## Agentic control plane

`createAgentControlPlane()` inventories an agent's registrations, delegations,
tasks, credential grants, allowances, mandates, leases, and other capabilities
through small `AgentControlSource` adapters. Revocation activates a durable kill
switch first, then fans out cleanup to every source. Pass the control plane to
`createAgency({ control, ... })`; action requests, lease issuance, and execution
then fail closed while the agent is disabled.

## Handoffs, simulation, and telemetry

`createAgentDelegationAuthority()` issues durable, revocable delegation grants
inside Agency. Every child must attenuate its parent's user, audience, expiry,
action scopes, effects, resource boundaries, and spend ceiling; delegation
depth is bounded and revocation cascades to descendants. Pass the authority as
`createAgency({ delegations: authority, ... })` to re-check the complete active
chain when an action is requested, when its execution lease is issued, and
immediately before that lease is consumed.

```ts
const delegations = createAgentDelegationAuthority({
  audience: "https://app.example",
  store: createMemoryAgentDelegationStore(), // use PostgreSQL in production
});

const grant = await delegations.issue({
  audience: "https://app.example",
  issuerAgentId: "user-agent",
  subjectAgentId: "calendar-agent",
  userId: "user-1",
  scopes: ["calendar.create"],
  effects: ["write", "external-network"],
  resourceTypes: ["calendar"],
  expiresAt: Date.now() + 3_600_000,
});
```

- `signAgentHandoff()` / `verifyAgentHandoff()` create audience-bound,
  expiring, replay-protected agent-to-agent capability envelopes. Use
  `attenuateAgentHandoff()` for additional hops so scopes, spend, expiry, and
  user identity cannot escalate.
- `signAgentHandoffWith()` / `verifyAgentHandoffWith()` accept independent
  signer and verifier providers over canonical bytes. Cloud KMS/HSM adapters
  can keep private keys non-exportable, rotate by `keyId`, and reject algorithms
  without changing the handoff wire contract. HS256 remains available for
  compatibility and local development.
- `simulateAction()` evaluates policy and produces the same canonical binding
  without storing an action, issuing a lease, or running an effect.
- `createAgencyTelemetryEmitter()` maps every Agency event to stable
  `agent.*` event names and attributes that can feed OpenTelemetry or any audit
  sink without coupling the core package to a telemetry vendor.

Memory stores are development defaults. Production deployments should supply
durable, transactional stores for Agency state, kill switches, and handoff
nonces.

### PostgreSQL production state

`agencyPostgresSchemaSql()` creates indexed tables for actions, approvals,
rejections, leases, receipts, kill switches, and replay nonces. The adapters
accept a small structural `AgencySqlClient`, so Bun SQL, Neon, `pg`, and
transaction-aware host clients can be used without coupling the core package to
a database driver.

```ts
const store = createPostgresAgencyStore({ client: sqlClient });
const controlStore = createPostgresAgentControlStore({ client: sqlClient });
const replayStore = createPostgresHandoffReplayStore({ client: sqlClient });
```

Lease consumption is one conditional `UPDATE`, making concurrent execution
attempts safe across processes. Handoff nonces are persisted as SHA-256 digests,
not bearer values. Apply `agencyPostgresSchemaSql()` during deployment before
starting workers.

Security invariants:

- Approval and rejection are bound to the canonical action, actor, resource,
  effects, input digest, spend, and expiry.
- Approval-versus-rejection decisions are first-writer-wins, including across
  PostgreSQL processes; a later concurrent decision cannot replace the original
  operator decision.
- A rejected action can never receive an execution lease.
- Policy is re-evaluated after approval and immediately before issuing a lease.
- Execution leases are short-lived and single-use.
- A consumed lease remains consumed when provider execution fails.
- Successful and failed executions produce receipts.
- The default policy helper is deny-all; permissive policy is explicit.

## Health checks

`@absolutejs/agency/health` gives checks for `@absolutejs/health` (an
optional peer):

```ts
import { createHealthChecker } from "@absolutejs/health";
import { createAgencyHealthChecks } from "@absolutejs/agency/health";

const checker = createHealthChecker({ checks: createAgencyHealthChecks() });
```

| Check                | Fails when                                                                                                           |
| -------------------- | -------------------------------------------------------------------------------------------------------------------- |
| `agency_store`       | The action store keeps failing. Missing tables fail at once.                                                         |
| `agency_policy`      | The policy decision point keeps failing or timing out. A refused key fails at once. A deny decision doesn't count.   |
| `agency_events`      | The event sink keeps failing (each failure also fails the call that emitted it).                                     |
| `agency_control`     | The kill-switch store or a control source's inventory keeps failing.                                                 |
| `agency_delegations` | The delegation store keeps failing.                                                                                  |
| `agency_handoff`     | The handoff signer, verifier or replay store keeps failing. A handoff that doesn't verify doesn't count.             |
| `agency_revocation`  | A control source's last revoke failed. Fails at once and stays failed, however long ago, until a revoke there works. |

`createAgency`, `createAgentControlPlane`, `createAgentDelegationAuthority`
and the handoff functions record their calls; nothing to wire. Refusals
(`AgencyRefusedError`) never count. Messages carry dependency, method and
control-source names only, never an action, agent, user or reason. Options:
`windowMs` (15 min), `failAfter` (3), `graceMs` (2 min), `exclude`,
`describe`, `group`.

`createAuthzenPolicyDecisionPoint` now gives up on an evaluation after
`timeoutMs` (default 10 s), and its error carries the HTTP `status`.

## Apps that may not create schemas

On a shared database an app usually owns one schema and may not make more. Pass
a prefix instead of a schema name, to the SQL and to every store:

```ts
const tables = { prefix: "agency" };

agencyPostgresSchemaSql(tables);
// and `namespace: tables` when you create a store
```

The tables are then made in the connection's own schema, as `agency_…`. A prefix
is at most 16 lowercase letters, digits and underscores.

## License

Business Source License 1.1. Production use is free except offering it as a competing hosted AI agent authorization, tool-permission or human-approval service; see the Additional Use Grant in [LICENSE](./LICENSE). Converts to Apache 2.0 on December 9, 2030.

## 0.9 migration and recovery

Stop old workers, preserve legacy records read-only and apply the appended agency-journal@0.9.0 migration. Custom stores implement tenant-scoped read and list plus atomic commit(row, previousRevision), inserting only for zero. Reconcile old business keys offline before accepting traffic. Quarantine existing or uncertain effects in the host authorization callback. Never blindly resubmit old work. Request and approve eligible pending work afresh. Existing action IDs, approvals and leases are incompatible.

Bind each instance to a verified tenant. Check authorize against the current principal, full action, executor and supplied details on every operation. Restrict both list and item inspection. Verify reviews against independent evidence, the exact pending lease and result digest. Scope control and delegation stores to the same tenant. Return a trusted, immutable policyRevision covering every policy input that changes authority. For a local Policy engine use its revision method. Include remote policy revisions for external decision services. Reject unavailable revisions. Require fresh independent approval evidence after a policy change or no-effect review. Bind it to the new revision and priorReview when present.

Use one host business key across retries. Agency scopes it by tenant, user and agent. Keep request fields including absolute expiry stable. Execute with the approved actionId, a fresh single-use lease, and an executor bound by host policy to that exact operation. Multiple leases share one dispatch claim. A new lease after completion only retrieves the protected result for the original executor and costs. An expired or rejected action cannot replay.

Supply durable confidential results.save and results.load with immutable keys. Store the exact supplied envelope and verify access outside the model. Use JSON-safe values up to 8 MiB or a protected reference. Use createMemoryAgencyResults only with synthetic data. An unavailable or altered result fails closed. Retain referenced outputs and clean orphan writes only after reconciliation.

After a handler failure or an interrupted completion, inspect pending claims. Never retry automatically. Quiesce the original worker and verify the provider outcome before calling review(actionId, {leaseId, operator, reason, evidence, decision: "confirm", result}). For verified no effect use decision "no-effect" without result, then provide a fresh approval. The journal records review evidence and receipts separately from protected outputs.

### Supervised execution in 0.9.1

Use checkLease(tenant, actionId, leaseId, executor) before dispatch and
during execution. It checks current policy and permissions without extending
the deadline. inspectAttempt(tenant, actionId, leaseId) checks one exact
receipt against protected storage without reissuing execution authority.
An absent receipt does not establish that an action had no effect.

After the normal migrations run agencyResultsSql(namespace) once. Configure
createPostgresAgencyResults with the same tenant, namespace, client and a
host-owned authenticated encryption codec. Bind the entire supplied context
as associated data. Keep old keys available for reads. Existing result
references need their original store or verified offline transfer before
cutover. Retain unreferenced objects for review after an interrupted commit.

### Protected storage codec

createAgencyWebCryptoCodec({activeKeyId, keys}) accepts a map of
non-exportable AES-256-GCM CryptoKeys. Use separate rings for Queue
approved requests and Agency results. Provision durable keys on the
host. Never generate a new ring on worker restart. Use a unique ID
per key, add the next key before switching writers, and retain previous
read keys until all dependent objects and backups have expired or been
migrated. Rewrap Queue requests under review before retiring a key.
The codec binds the supplied context and accepts round-trippable JSON
up to 4 MiB. A managed key service can implement AgencyCodec directly.
