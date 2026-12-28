import { expect, test } from "bun:test";
import type { SQL } from "bun";
import { getTableConfig, type PgTable } from "drizzle-orm/pg-core";
import { drizzle } from "drizzle-orm/bun-sql";
import {
  agencyDrizzleSchema,
  agencyPostgresSchemaSql,
  agencyResultsSql,
  createDrizzleAgentControlStore,
  createDrizzleHandoffReplayStore,
  createPostgresAgencyResults,
  createPostgresAgencyStore,
  createPostgresAgentControlStore,
  createPostgresHandoffReplayStore,
} from "../src";
import { queryClientOf, withTenantDatabase } from "./tenantDatabase";

const databaseUrl = process.env.DATABASE_URL;
const namespace = { prefix: "app_agency" };

/** Every table and column the Drizzle schema names, as the SQL made them. */
const expectTablesMatch = async (sql: SQL, tables: PgTable[], own: string) => {
  for (const table of tables) {
    const { columns, name, schema } = getTableConfig(table);
    expect(schema).toBeUndefined();
    const made =
      await sql`select column_name from information_schema.columns where table_schema = ${own} and table_name = ${name}`;
    const names = made.map((row: { column_name: string }) => row.column_name);
    for (const column of columns) expect(names).toContain(column.name);
  }
};

test("a prefix creates no schema and is short enough to name everything", () => {
  expect(agencyPostgresSchemaSql(namespace)).not.toContain("CREATE SCHEMA");
  expect(() => agencyPostgresSchemaSql({ prefix: "bad-name" })).toThrow();
  expect(() => agencyPostgresSchemaSql({ prefix: "a".repeat(17) })).toThrow(
    "over 16 characters",
  );
});

test.skipIf(!databaseUrl)(
  "an app that may not create schemas keeps Agency's tables under a prefix",
  () =>
    withTenantDatabase(databaseUrl!, async (sql, own) => {
      const schema = agencyPostgresSchemaSql(namespace);
      await sql.unsafe(schema + agencyResultsSql(namespace));
      await sql.unsafe(schema);
      await expectTablesMatch(
        sql,
        Object.values(agencyDrizzleSchema(namespace)),
        own,
      );
      const client = queryClientOf(sql);
      const db = drizzle({ client: sql });
      const controls = [
        createPostgresAgentControlStore({ client, namespace }),
        createDrizzleAgentControlStore(db, { namespace }),
      ];
      for (const control of controls) {
        const stop = {
          activatedAt: 1,
          activatedBy: "person",
          agentId: "agent",
          reason: "test",
        };
        await control.setKillSwitch(stop);
        expect(await control.getKillSwitch("agent")).toEqual(stop);
        await control.clearKillSwitch("agent");
        expect(await control.getKillSwitch("agent")).toBeUndefined();
      }
      const later = Date.now() + 60_000;
      const replays = [
        createPostgresHandoffReplayStore({ client, namespace }),
        createDrizzleHandoffReplayStore(db, { namespace }),
      ];
      expect(await replays[0]!.consume("nonce", later)).toBe(true);
      expect(await replays[1]!.consume("nonce", later)).toBe(false);
      expect(
        await createPostgresAgencyStore({ client, namespace }).list("tenant"),
      ).toEqual([]);
      const results = createPostgresAgencyResults({
        client,
        codec: {
          open: async (_context, text) => JSON.parse(text),
          seal: async (_context, value) => JSON.stringify(value),
        },
        namespace,
        tenantId: "tenant",
      });
      expect(typeof results).toBe("object");
    }),
);
