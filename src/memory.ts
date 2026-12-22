import type {
  AgencyJournal,
  AgencyStore,
  ActionRequest,
  AgencyResults,
} from "./types";
export type MemoryAgencyStore = AgencyStore & {
  replaceAction(action: ActionRequest): Promise<void>;
};
export function createMemoryAgencyStore(): MemoryAgencyStore {
  const rows = new Map<string, AgencyJournal>();
  return {
    async read(t, id) {
      const row = rows.get(id);
      return row?.tenantId === t ? structuredClone(row) : undefined;
    },
    async list(t, agent) {
      return structuredClone(
        [...rows.values()].filter(
          (r) =>
            r.tenantId === t &&
            (agent === undefined || r.action.actor.agentId === agent),
        ),
      );
    },
    async commit(row, previous) {
      const old = rows.get(row.action.actionId);
      if (
        (old?.revision ?? 0) !== previous ||
        row.revision !== previous + 1 ||
        (old &&
          (old.tenantId !== row.tenantId ||
            old.action.actor.agentId !== row.action.actor.agentId))
      )
        return false;
      rows.set(row.action.actionId, structuredClone(row));
      return true;
    },
    async replaceAction(a) {
      const row = rows.get(a.actionId);
      if (row) {
        row.action = structuredClone(a);
        row.revision++;
      }
    },
  };
}
/** Fictional data only. Live results require a protected durable store. */
export function createMemoryAgencyResults(): AgencyResults {
  const data = new Map<string, unknown>();
  return {
    async save(k, v) {
      if (data.has(k)) throw Error("Duplicate output");
      data.set(k, structuredClone(v));
    },
    async load(k) {
      if (!data.has(k)) throw Error("Missing output");
      return structuredClone(data.get(k));
    },
  };
}
