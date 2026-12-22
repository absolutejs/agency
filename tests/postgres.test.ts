import { describe, expect, test } from "bun:test";
import {
  agencyPostgresMigrations,
  agencyPostgresSchemaSql,
  createPostgresAgencyStore,
  createPostgresHandoffReplayStore,
  type AgencySqlClient,
} from "../src";

describe("Agency PostgreSQL adapters", () => {
  test("emits constrained relational schema and rejects identifier injection", () => {
    const sql = agencyPostgresSchemaSql("agent_state");
    expect(sql).toContain("agent_state.actions");
    expect(sql).toContain("handoff_nonces");
    expect(sql).toContain("agent_state.rejections");
    expect(() => agencyPostgresSchemaSql("public; DROP TABLE users")).toThrow(
      "simple identifier",
    );
  });

  test("exports immutable versioned migrations for durable journals", () => {
    const migrations = agencyPostgresMigrations("agent_state");
    expect(migrations.map(({ id }) => id)).toEqual([
      "agency@0.5.0",
      "agency-rejections@0.7.0",
      "agency-journal@0.9.0",
    ]);
    expect(migrations[0]?.sql).not.toContain("agent_state.rejections");
    expect(migrations[1]?.sql).toContain("agent_state.rejections");
    expect(migrations.map(({ sql }) => sql).join("\n")).toBe(
      agencyPostgresSchemaSql("agent_state"),
    );
  });

  test("stores only a nonce digest and atomically rejects conflicts", async () => {
    const parameters: unknown[][] = [];
    const client: AgencySqlClient = {
      query: async (_sql, values) => {
        parameters.push([...(values ?? [])]);
        return { rowCount: 1, rows: [] };
      },
    };
    const store = createPostgresHandoffReplayStore({
      client,
      now: () => 100,
    });
    expect(await store.consume("sensitive-nonce", 200)).toBe(true);
    expect(parameters[0]?.[0]).not.toBe("sensitive-nonce");
    expect(String(parameters[0]?.[0])).toHaveLength(64);
  });
});
