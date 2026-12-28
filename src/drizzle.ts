import { tablesOf, type AgencyTables } from "./tables";
import { createPostgresAgencyStore } from "./postgres";
import { AgencyRefusedError } from "./errors";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import {
  bigint,
  customType,
  index,
  pgSchema,
  pgTable,
  text,
  type AnyPgColumn,
  type PgAsyncDatabase,
} from "drizzle-orm/pg-core";
import { digest } from "./canonical";
import type { AgentControlStore, AgentKillSwitch } from "./control";
import type { AgentDelegation, AgentDelegationStore } from "./delegation";
import type { HandoffReplayStore } from "./handoff";
import type {
  ActionApproval,
  ActionReceipt,
  ActionRejection,
  ActionRequest,
  AgencyStore,
  ExecutionLease,
} from "./types";

type AnyPgDatabase = PgAsyncDatabase<any, any>;
const portableJsonb = customType<{ data: unknown; driverData: unknown }>({
  dataType: () => "jsonb",
  fromDriver: (value) =>
    typeof value === "string" ? JSON.parse(value) : value,
  toDriver: (value) => JSON.stringify(value),
});
const encodedJsonb = <Value>(value: Value) =>
  sql<Value>`${JSON.stringify(value)}::text::jsonb`;

export const agencyDrizzleSchema = (namespace: AgencyTables = "agency") => {
  const { own, schema } = tablesOf(namespace);
  const table = (schema ? pgSchema(schema).table : pgTable) as typeof pgTable;
  const actions = table(
    `${own}actions`,
    {
      action_id: text().primaryKey(),
      actor_id: text().notNull(),
      created_at: bigint({ mode: "number" }).notNull(),
      data: portableJsonb().$type<ActionRequest>().notNull(),
    },
    (table) => [
      index(`${own}actions_actor_created_idx`).on(
        table.actor_id,
        table.created_at.desc(),
      ),
    ],
  );
  const approvals = table(`${own}approvals`, {
    action_id: text()
      .primaryKey()
      .references(() => actions.action_id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    approved_at: bigint({ mode: "number" }).notNull(),
    data: portableJsonb().$type<ActionApproval>().notNull(),
  });
  const rejections = table(`${own}rejections`, {
    action_id: text()
      .primaryKey()
      .references(() => actions.action_id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    data: portableJsonb().$type<ActionRejection>().notNull(),
    rejected_at: bigint({ mode: "number" }).notNull(),
  });
  const leases = table(`${own}leases`, {
    action_id: text()
      .notNull()
      .references(() => actions.action_id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    consumed_at: bigint({ mode: "number" }),
    data: portableJsonb().$type<ExecutionLease>().notNull(),
    issued_at: bigint({ mode: "number" }).notNull(),
    lease_id: text().primaryKey(),
  });
  const receipts = table(`${own}receipts`, {
    action_id: text()
      .notNull()
      .references(() => actions.action_id, { onDelete: "cascade" }),
    actor_id: text().notNull(),
    completed_at: bigint({ mode: "number" }).notNull(),
    data: portableJsonb().$type<ActionReceipt>().notNull(),
    receipt_id: text().primaryKey(),
  });
  const killSwitches = table(`${own}kill_switches`, {
    activated_at: bigint({ mode: "number" }).notNull(),
    agent_id: text().primaryKey(),
    data: portableJsonb().$type<AgentKillSwitch>().notNull(),
  });
  const handoffNonces = table(
    `${own}handoff_nonces`,
    {
      expires_at: bigint({ mode: "number" }).notNull(),
      nonce_hash: text().primaryKey(),
    },
    (table) => [index(`${own}handoff_nonces_expiry_idx`).on(table.expires_at)],
  );
  const delegations = table(
    `${own}delegations`,
    {
      data: portableJsonb().$type<AgentDelegation>().notNull(),
      delegation_id: text().primaryKey(),
      expires_at: bigint({ mode: "number" }).notNull(),
      issuer_agent_id: text().notNull(),
      parent_delegation_id: text().references(
        (): AnyPgColumn => delegations.delegation_id,
      ),
      revoked_at: bigint({ mode: "number" }),
      subject_agent_id: text().notNull(),
    },
    (table) => [
      index(`${own}delegations_subject_idx`).on(
        table.subject_agent_id,
        table.expires_at.desc(),
      ),
      index(`${own}delegations_issuer_idx`).on(
        table.issuer_agent_id,
        table.expires_at.desc(),
      ),
      index(`${own}delegations_parent_idx`).on(table.parent_delegation_id),
    ],
  );

  return {
    journal: table(`${own}action_journal`, {
      action_id: text().primaryKey(),
      tenant_id: text().notNull(),
      actor_id: text().notNull(),
      revision: bigint({ mode: "number" }).notNull(),
      data: portableJsonb().notNull(),
    }),
    actions,
    approvals,
    delegations,
    handoffNonces,
    killSwitches,
    leases,
    receipts,
    rejections,
  };
};

export const createDrizzleAgencyStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgencyTables } = {},
): AgencyStore => {
  return createPostgresAgencyStore({
    namespace: options.namespace,
    client: {
      async query<Row>(query: string, params: readonly unknown[] = []) {
        const stmt = sql.empty();
        for (const part of query.split(/(\$\d+)/))
          stmt.append(
            /^\$\d+$/.test(part)
              ? sql`${params[Number(part.slice(1)) - 1]}`
              : sql.raw(part),
          );
        const result = (await db.execute(stmt)) as unknown as
          Row[] | { rows: Row[] };
        const rows = Array.isArray(result) ? result : result.rows;
        return { rows, rowCount: rows.length };
      },
    },
  });
};
export const createDrizzleAgentControlStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgencyTables } = {},
): AgentControlStore => {
  const { killSwitches } = agencyDrizzleSchema(options.namespace);
  return {
    clearKillSwitch: async (agentId) => {
      await db.delete(killSwitches).where(eq(killSwitches.agent_id, agentId));
    },
    getKillSwitch: async (agentId) =>
      (
        await db
          .select({ data: killSwitches.data })
          .from(killSwitches)
          .where(eq(killSwitches.agent_id, agentId))
          .limit(1)
      )[0]?.data,
    setKillSwitch: async (killSwitch) => {
      await db
        .insert(killSwitches)
        .values({
          activated_at: killSwitch.activatedAt,
          agent_id: killSwitch.agentId,
          data: encodedJsonb(killSwitch),
        })
        .onConflictDoUpdate({
          set: {
            activated_at: killSwitch.activatedAt,
            data: encodedJsonb(killSwitch),
          },
          target: killSwitches.agent_id,
        });
    },
  };
};

export const createDrizzleHandoffReplayStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgencyTables; now?: () => number } = {},
): HandoffReplayStore => {
  const { handoffNonces } = agencyDrizzleSchema(options.namespace);
  const now = options.now ?? Date.now;
  return {
    consume: async (nonce, expiresAt) => {
      if (expiresAt <= now()) return false;
      const rows = await db
        .insert(handoffNonces)
        .values({ expires_at: expiresAt, nonce_hash: await digest(nonce) })
        .onConflictDoNothing()
        .returning({ id: handoffNonces.nonce_hash });
      return rows.length === 1;
    },
  };
};

export const createDrizzleAgentDelegationStore = <DB extends AnyPgDatabase>(
  db: DB,
  options: { namespace?: AgencyTables } = {},
): AgentDelegationStore => {
  const { delegations } = agencyDrizzleSchema(options.namespace);
  return {
    get: async (id) =>
      (
        await db
          .select({ data: delegations.data })
          .from(delegations)
          .where(eq(delegations.delegation_id, id))
          .limit(1)
      )[0]?.data,
    listForAgent: async (agentId) =>
      (
        await db
          .select({ data: delegations.data })
          .from(delegations)
          .where(
            or(
              eq(delegations.issuer_agent_id, agentId),
              eq(delegations.subject_agent_id, agentId),
            ),
          )
          .orderBy(desc(delegations.expires_at))
      ).map(({ data }) => data),
    revokeTree: (id, revokedAt) =>
      db.transaction(async (transaction) => {
        const pending = [id];
        const ids = new Set<string>();
        while (pending.length > 0) {
          const parents = pending.splice(0);
          const rows = await transaction
            .select({
              id: delegations.delegation_id,
              parentId: delegations.parent_delegation_id,
            })
            .from(delegations)
            .where(
              or(
                inArray(delegations.delegation_id, parents),
                inArray(delegations.parent_delegation_id, parents),
              ),
            )
            .for("update");
          for (const row of rows) {
            if (ids.has(row.id)) continue;
            ids.add(row.id);
            if (row.parentId !== null) pending.push(row.id);
          }
        }
        if (ids.size === 0) return 0;
        const active = await transaction
          .select({ data: delegations.data, id: delegations.delegation_id })
          .from(delegations)
          .where(
            and(
              inArray(delegations.delegation_id, [...ids]),
              isNull(delegations.revoked_at),
            ),
          );
        for (const row of active)
          await transaction
            .update(delegations)
            .set({
              data: encodedJsonb({ ...row.data, revokedAt }),
              revoked_at: revokedAt,
            })
            .where(eq(delegations.delegation_id, row.id));
        return active.length;
      }),
    save: async (grant) => {
      const rows = await db
        .insert(delegations)
        .values({
          data: encodedJsonb(grant),
          delegation_id: grant.delegationId,
          expires_at: grant.expiresAt,
          issuer_agent_id: grant.issuerAgentId,
          parent_delegation_id: grant.parentDelegationId ?? null,
          revoked_at: grant.revokedAt ?? null,
          subject_agent_id: grant.subjectAgentId,
        })
        .onConflictDoNothing()
        .returning({ id: delegations.delegation_id });
      if (rows.length !== 1)
        throw new AgencyRefusedError("Delegation already exists");
    },
  };
};
