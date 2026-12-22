import { describe, expect, test } from "bun:test";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { agencyDrizzleSchema } from "../src";

// Assigning each exported table to PgTable fails `bun run typecheck` when the
// tables are built against a drizzle-orm whose table config differs from the
// installed one (rc.5 added the required `isAlias` field).
const schema = agencyDrizzleSchema("agent_state");
const tables: Record<keyof typeof schema, PgTable> = {
  actions: schema.actions,
  journal: schema.journal,
  approvals: schema.approvals,
  delegations: schema.delegations,
  handoffNonces: schema.handoffNonces,
  killSwitches: schema.killSwitches,
  leases: schema.leases,
  receipts: schema.receipts,
  rejections: schema.rejections,
};

describe("agencyDrizzleSchema", () => {
  test("exports PgTable values for the installed drizzle-orm", () => {
    expect(
      Object.values(tables).map((table) => getTableConfig(table).schema),
    ).toEqual(Array(9).fill("agent_state"));
    expect(getTableConfig(tables.handoffNonces).name).toBe("handoff_nonces");
  });
});
