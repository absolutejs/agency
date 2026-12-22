export type AgentActor = {
  agentId: string;
  delegationId?: string;
  organizationId?: string;
  scopes: ReadonlyArray<string>;
  userId: string;
};

export type ActionEffect =
  | "delete"
  | "external-network"
  | "purchase"
  | "read"
  | "send"
  | "transfer"
  | "write"
  | (string & {});

export type Money = {
  amountMinor: number;
  currency: string;
};

export type ActionRequestInput = {
  action: string;
  actor: AgentActor;
  authorizationDetails?: ReadonlyArray<Record<string, unknown>>;
  context?: Record<string, unknown>;
  effects: ReadonlyArray<ActionEffect>;
  expiresAt?: number;
  idempotencyKey?: string;
  input?: unknown;
  resource: {
    id: string;
    properties?: Record<string, unknown>;
    type: string;
  };
  spend?: Money;
};

export type ActionRequest = ActionRequestInput & {
  actionId: string;
  createdAt: number;
  inputDigest: string;
};

export type ApprovalPrerequisite = {
  description?: string;
  kind: "approval" | "attestation" | "consent" | "justification" | "risk-check";
  metadata?: Record<string, unknown>;
  prerequisiteId: string;
  title: string;
};

type DecisionBase = {
  decisionId: string;
  evaluatedAt: number;
  expiresAt?: number;
  metadata?: Record<string, unknown>;
};

export type ActionDecision =
  | (DecisionBase & { kind: "allow" })
  | (DecisionBase & {
      kind: "deny";
      prerequisites?: ReadonlyArray<ApprovalPrerequisite>;
      reason: string;
      requestable: boolean;
    });

export type ActionApproval = {
  policyRevision?: string;
  actionId: string;
  approvalId: string;
  approvedAt: number;
  approvedBy: string;
  approvedUntil: number;
  bindingDigest: string;
  conditions?: Record<string, unknown>;
  state?: unknown;
};

export type ActionRejection = {
  actionId: string;
  bindingDigest: string;
  reason: string;
  rejectedAt: number;
  rejectedBy: string;
  rejectionId: string;
  state?: unknown;
};

export type ExecutionLease = {
  policyRevision: string;
  approvalId?: string;
  replay?: boolean;
  actionId: string;
  bindingDigest: string;
  consumedAt?: number;
  expiresAt: number;
  issuedAt: number;
  leaseId: string;
  maximumUses: 1;
};

export type ActionReceipt = {
  actionId: string;
  completedAt: number;
  costs?: ReadonlyArray<Money>;
  error?: string;
  executor: string;
  leaseId: string;
  receiptId: string;
  resultDigest?: string;
  startedAt: number;
  status: "failed" | "succeeded";
};

export type PolicyEvaluation = {
  action: ActionRequest;
  approval?: ActionApproval;
  now: number;
};

export type PolicyDecisionPoint = {
  evaluate: (
    evaluation: PolicyEvaluation,
  ) => Promise<ActionDecision> | ActionDecision;
};

export type ActionReview = {
  leaseId: string;
  operator: string;
  reason: string;
  evidence: string;
  decision: "confirm" | "no-effect";
};
export type AgencyJournal = {
  action: ActionRequest;
  tenantId: string;
  revision: number;
  binding: string;
  policyRevision: string;
  approval?: ActionApproval;
  approvals: ActionApproval[];
  rejection?: ActionRejection;
  leases: ExecutionLease[];
  attempt?: {
    leaseId: string;
    executor: string;
    startedAt: number;
    costs?: readonly Money[];
  };
  completion?: { key: string; receipt: ActionReceipt };
  reviews: (ActionReview & { at: number })[];
  needsApproval: boolean;
};
export type AgencyStore = {
  read(tenantId: string, id: string): Promise<AgencyJournal | undefined>;
  list(tenantId: string, agentId?: string): Promise<AgencyJournal[]>;
  commit(row: AgencyJournal, previous: number): Promise<boolean>;
};
export type AgencyAccess = {
  policyRevision?: string;
  priorReview?: ActionReview;
  operation:
    | "request"
    | "approve"
    | "reject"
    | "issue"
    | "execute"
    | "review"
    | "inspect"
    | "replay";
  tenantId: string;
  action?: ActionRequest;
  agentId?: string;
  executor?: string;
  leaseId?: string;
  review?: ActionReview;
  approval?: ActionApproval;
  rejection?: ActionRejection;
  resultDigest?: string;
};
export type AgencyResults = {
  save(key: string, value: unknown): Promise<void>;
  load(key: string): Promise<unknown>;
};
export type AgencyEvent =
  | { action: ActionRequest; type: "action.requested" }
  | { actionId: string; approval: ActionApproval; type: "action.approved" }
  | { actionId: string; decision: ActionDecision; type: "action.decided" }
  | { actionId: string; lease: ExecutionLease; type: "action.lease-issued" }
  | { actionId: string; receipt: ActionReceipt; type: "action.completed" }
  | { actionId: string; rejection: ActionRejection; type: "action.rejected" };

export type AgencyOptions = {
  tenantId: string;
  authorize: (input: AgencyAccess) => boolean | Promise<boolean>;
  policyRevision: (action: ActionRequest) => string | Promise<string>;
  results: AgencyResults;
  control?: { assertActive: (agentId: string) => Promise<void> | void };
  delegations?: {
    assertAllows: (
      action: ActionRequestInput,
    ) => Promise<{ expiresAt?: number }> | { expiresAt?: number };
  };
  defaultLeaseTtlMs?: number;
  emit?: (event: AgencyEvent) => Promise<void> | void;
  now?: () => number;
  policy: PolicyDecisionPoint;
  store: AgencyStore;
};
