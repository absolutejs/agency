import { AgencyRefusedError } from "./errors";
import { digest } from "./canonical";
import type { AgentControlStore, AgentKillSwitch } from "./control";
import type { AgentDelegation, AgentDelegationStore } from "./delegation";
import type { HandoffReplayStore } from "./handoff";
import type { AgencyStore } from "./types";

export type AgencySqlResult<Row> = {
  rowCount: number;
  rows: ReadonlyArray<Row>;
};

export type AgencySqlClient = {
  query: <Row = Record<string, unknown>>(
    sql: string,
    parameters?: ReadonlyArray<unknown>,
  ) => Promise<AgencySqlResult<Row>>;
};

const namespaceOf = (namespace: string) => {
  if (!/^[a-z_][a-z0-9_]*$/.test(namespace))
    throw new Error("Agency PostgreSQL namespace must be a simple identifier");
  return namespace;
};

export type AgencyPostgresMigration = {
  id: string;
  sql: string;
};

export const agencyPostgresMigrations = (
  namespace = "agency",
): ReadonlyArray<AgencyPostgresMigration> => {
  const ns = namespaceOf(namespace);
  return [
    {
      id: "agency@0.5.0",
      sql: `CREATE SCHEMA IF NOT EXISTS ${ns};
CREATE TABLE IF NOT EXISTS ${ns}.actions (
  action_id text PRIMARY KEY,
  actor_id text NOT NULL,
  created_at bigint NOT NULL,
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS actions_actor_created_idx ON ${ns}.actions (actor_id, created_at DESC);
CREATE TABLE IF NOT EXISTS ${ns}.approvals (
  action_id text PRIMARY KEY REFERENCES ${ns}.actions(action_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  approved_at bigint NOT NULL,
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS ${ns}.leases (
  lease_id text PRIMARY KEY,
  action_id text NOT NULL REFERENCES ${ns}.actions(action_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  issued_at bigint NOT NULL,
  consumed_at bigint,
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS ${ns}.receipts (
  receipt_id text PRIMARY KEY,
  action_id text NOT NULL REFERENCES ${ns}.actions(action_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  completed_at bigint NOT NULL,
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS ${ns}.kill_switches (
  agent_id text PRIMARY KEY,
  activated_at bigint NOT NULL,
  data jsonb NOT NULL
);
CREATE TABLE IF NOT EXISTS ${ns}.handoff_nonces (
  nonce_hash text PRIMARY KEY,
  expires_at bigint NOT NULL
);
CREATE INDEX IF NOT EXISTS handoff_nonces_expiry_idx ON ${ns}.handoff_nonces (expires_at);
CREATE TABLE IF NOT EXISTS ${ns}.delegations (
  delegation_id text PRIMARY KEY,
  parent_delegation_id text REFERENCES ${ns}.delegations(delegation_id),
  issuer_agent_id text NOT NULL,
  subject_agent_id text NOT NULL,
  expires_at bigint NOT NULL,
  revoked_at bigint,
  data jsonb NOT NULL
);
CREATE INDEX IF NOT EXISTS delegations_subject_idx ON ${ns}.delegations (subject_agent_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS delegations_issuer_idx ON ${ns}.delegations (issuer_agent_id, expires_at DESC);
CREATE INDEX IF NOT EXISTS delegations_parent_idx ON ${ns}.delegations (parent_delegation_id);`,
    },
    {
      id: "agency-rejections@0.7.0",
      sql: `CREATE TABLE IF NOT EXISTS ${ns}.rejections (
  action_id text PRIMARY KEY REFERENCES ${ns}.actions(action_id) ON DELETE CASCADE,
  actor_id text NOT NULL,
  rejected_at bigint NOT NULL,
  data jsonb NOT NULL
);`,
    },
    {
      id: "agency-journal@0.9.0",
      sql: `CREATE TABLE IF NOT EXISTS ${ns}.action_journal (action_id text PRIMARY KEY, tenant_id text NOT NULL, actor_id text NOT NULL,revision bigint NOT NULL,data jsonb NOT NULL);
CREATE INDEX IF NOT EXISTS journal_tenant_agent_idx ON ${ns}.action_journal(tenant_id,actor_id);`,
    },
  ];
};

export const agencyPostgresSchemaSql = (namespace = "agency") =>
  agencyPostgresMigrations(namespace)
    .map(({ sql }) => sql)
    .join("\n");

type DataRow<Value> = { data: Value };

export const createPostgresAgencyStore = ({
  client,
  namespace = "agency",
}: {
  client: AgencySqlClient;
  namespace?: string;
}): AgencyStore => {
  const ns = namespaceOf(namespace);
  const t = ns + ".action_journal";
  const rows = async (where: string, args: unknown[]) => {
    const result = await client.query<{
      data: import("./types").AgencyJournal | string;
    }>("SELECT data FROM " + t + " WHERE tenant_id=$1 " + where, args);
    return result.rows.map((r) =>
      typeof r.data === "string" ? JSON.parse(r.data) : r.data,
    );
  };
  return {
    async read(tenant, id) {
      return (await rows("AND action_id=$2", [tenant, id]))[0];
    },
    list(tenant, agent) {
      return agent === undefined
        ? rows("", [tenant])
        : rows("AND actor_id=$2", [tenant, agent]);
    },
    async commit(row, previous) {
      if (
        !Number.isSafeInteger(previous) ||
        previous < 0 ||
        row.revision !== previous + 1
      )
        throw Error("Invalid action revision");
      const params = [
        row.action.actionId,
        row.tenantId,
        row.action.actor.agentId,
        row.revision,
        JSON.stringify(row),
      ];
      const result =
        previous === 0
          ? await client.query(
              "INSERT INTO " +
                t +
                "(action_id,tenant_id,actor_id,revision,data) VALUES ($1,$2,$3,$4,$5::text::jsonb) ON CONFLICT DO NOTHING RETURNING revision",
              params,
            )
          : await client.query(
              "UPDATE " +
                t +
                " SET revision=$4,data=$5::text::jsonb WHERE action_id=$1 AND tenant_id=$2 AND actor_id=$3 AND revision=$6 RETURNING revision",
              [...params, previous],
            );
      return result.rows.length === 1;
    },
  };
};
export const createPostgresAgentControlStore = ({
  client,
  namespace = "agency",
}: {
  client: AgencySqlClient;
  namespace?: string;
}): AgentControlStore => {
  const ns = namespaceOf(namespace);
  return {
    clearKillSwitch: async (agentId) => {
      await client.query(
        `DELETE FROM ${ns}.kill_switches WHERE agent_id = $1`,
        [agentId],
      );
    },
    getKillSwitch: async (agentId) =>
      (
        await client.query<DataRow<AgentKillSwitch>>(
          `SELECT data FROM ${ns}.kill_switches WHERE agent_id = $1`,
          [agentId],
        )
      ).rows[0]?.data,
    setKillSwitch: async (killSwitch) => {
      await client.query(
        `INSERT INTO ${ns}.kill_switches (agent_id, activated_at, data) VALUES ($1, $2, $3::jsonb) ON CONFLICT (agent_id) DO UPDATE SET activated_at = EXCLUDED.activated_at, data = EXCLUDED.data`,
        [
          killSwitch.agentId,
          killSwitch.activatedAt,
          JSON.stringify(killSwitch),
        ],
      );
    },
  };
};

export const createPostgresHandoffReplayStore = ({
  client,
  namespace = "agency",
  now = Date.now,
}: {
  client: AgencySqlClient;
  namespace?: string;
  now?: () => number;
}): HandoffReplayStore => {
  const ns = namespaceOf(namespace);
  return {
    consume: async (nonce, expiresAt) => {
      if (expiresAt <= now()) return false;
      const nonceHash = await digest(nonce);
      const result = await client.query(
        `INSERT INTO ${ns}.handoff_nonces (nonce_hash, expires_at) VALUES ($1, $2) ON CONFLICT (nonce_hash) DO NOTHING`,
        [nonceHash, expiresAt],
      );
      return result.rowCount === 1;
    },
  };
};

export const createPostgresAgentDelegationStore = ({
  client,
  namespace = "agency",
}: {
  client: AgencySqlClient;
  namespace?: string;
}): AgentDelegationStore => {
  const ns = namespaceOf(namespace);
  return {
    get: async (id) =>
      (
        await client.query<DataRow<AgentDelegation>>(
          `SELECT data FROM ${ns}.delegations WHERE delegation_id=$1`,
          [id],
        )
      ).rows[0]?.data,
    listForAgent: async (agentId) =>
      (
        await client.query<DataRow<AgentDelegation>>(
          `SELECT data FROM ${ns}.delegations WHERE issuer_agent_id=$1 OR subject_agent_id=$1 ORDER BY expires_at DESC`,
          [agentId],
        )
      ).rows.map(({ data }) => data),
    revokeTree: async (id, revokedAt) =>
      (
        await client.query(
          `WITH RECURSIVE tree AS (SELECT delegation_id FROM ${ns}.delegations WHERE delegation_id=$1 UNION ALL SELECT child.delegation_id FROM ${ns}.delegations child JOIN tree parent ON child.parent_delegation_id=parent.delegation_id) UPDATE ${ns}.delegations SET revoked_at=$2, data=jsonb_set(data,'{revokedAt}',to_jsonb($2::bigint),true) WHERE delegation_id IN (SELECT delegation_id FROM tree) AND revoked_at IS NULL`,
          [id, revokedAt],
        )
      ).rowCount,
    save: async (grant) => {
      const result = await client.query(
        `INSERT INTO ${ns}.delegations (delegation_id,parent_delegation_id,issuer_agent_id,subject_agent_id,expires_at,revoked_at,data) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb) ON CONFLICT (delegation_id) DO NOTHING`,
        [
          grant.delegationId,
          grant.parentDelegationId ?? null,
          grant.issuerAgentId,
          grant.subjectAgentId,
          grant.expiresAt,
          grant.revokedAt ?? null,
          JSON.stringify(grant),
        ],
      );
      if (result.rowCount !== 1)
        throw new AgencyRefusedError("Delegation already exists");
    },
  };
};

export function agencyResultsSql(namespace = "agency") {
  return (
    "CREATE TABLE IF NOT EXISTS " +
    namespaceOf(namespace) +
    ".protected_results(tenant_id text NOT NULL,object_key text NOT NULL,ciphertext text NOT NULL,PRIMARY KEY(tenant_id,object_key));"
  );
}
/** Require a host codec with authenticated encryption and object-bound context. */
export function createPostgresAgencyResults({
  client,
  tenantId,
  namespace = "agency",
  codec,
}: {
  client: AgencySqlClient;
  tenantId: string;
  namespace?: string;
  codec: {
    seal(context: string, value: unknown): Promise<string>;
    open(context: string, ciphertext: string): Promise<unknown>;
  };
}): import("./types").AgencyResults {
  const table = namespaceOf(namespace) + ".protected_results";
  if (
    !tenantId.trim() ||
    typeof codec?.seal !== "function" ||
    typeof codec.open !== "function"
  )
    throw Error("Protected result codec required");
  const context = (key: string) => JSON.stringify([table, tenantId, key]);
  return {
    async save(key, value) {
      const sealed = await codec.seal(context(key), structuredClone(value));
      if (
        typeof sealed !== "string" ||
        !sealed.trim() ||
        Buffer.byteLength(sealed) > 8388608
      )
        throw Error("Invalid protected result");
      const result = await client.query(
        "INSERT INTO " +
          table +
          " (tenant_id,object_key,ciphertext) VALUES ($1,$2,$3) RETURNING object_key",
        [tenantId, key, sealed],
      );
      if (result.rowCount !== 1) throw Error("Protected result unavailable");
    },
    async load(key) {
      const result = await client.query<{ ciphertext: string }>(
        "SELECT ciphertext FROM " +
          table +
          " WHERE tenant_id=$1 AND object_key=$2",
        [tenantId, key],
      );
      if (result.rows.length !== 1) throw Error("Protected result unavailable");
      return codec.open(context(key), result.rows[0]!.ciphertext);
    },
  };
}
