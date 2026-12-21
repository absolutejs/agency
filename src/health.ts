/**
 * `@absolutejs/agency/health` — the health checks of Agency, for
 * `@absolutejs/health`. Each check is described, so a status page can import
 * it. All of them are for the team.
 *
 *   const checker = createHealthChecker({
 *     checks: createAgencyHealthChecks({
 *       exclude: ["agency_handoff"], // parts the app doesn't use
 *     }),
 *   });
 *
 * Nothing to wire: `createAgency`, `createAgentControlPlane`,
 * `createAgentDelegationAuthority` and the handoff functions record each call
 * to the dependencies they are given. Refusals don't count: a disabled agent,
 * an action outside its delegation, an expired or used lease, a deny
 * decision, a handoff that doesn't verify. Messages name dependencies,
 * methods, control sources and outcome kinds only: never an action, agent,
 * user or reason.
 */
import type {
  CheckResult,
  HealthCheckDefinition,
  HealthDescription,
  HealthStatus,
} from "@absolutejs/health";
import {
  agencyCounts,
  agencyHealthEvents,
  agencyRevocations,
  type AgencyFailureKind,
  type AgencyHealthEvent,
  type AgencyHealthSeries,
} from "./healthLog";

export { clearAgencyHealthLog, type AgencyHealthEvent } from "./healthLog";

export type AgencyHealthCheckName =
  | "agency_store"
  | "agency_policy"
  | "agency_events"
  | "agency_control"
  | "agency_revocation"
  | "agency_delegations"
  | "agency_handoff";

export type AgencyHealthOptions = {
  /** Suggested status page heading, for checks you make public. */
  group?: string;
  /** The window failures are counted over. Default 15 min. */
  windowMs?: number;
  /** Failures in a row, with no success between, that fail a check. Default 3. */
  failAfter?: number;
  /** After the checks are created, how long a failing check passes (with
   *  `observed.wouldBe`). Default 2 min. A source that didn't revoke is
   *  never graced. */
  graceMs?: number;
  /** Leave out checks for parts the app doesn't use. */
  exclude?: readonly AgencyHealthCheckName[];
  /** Per check: change its title, impact, audience, group or summary. */
  describe?: Partial<Record<AgencyHealthCheckName, Partial<HealthDescription>>>;
  /** Clock, for tests. */
  now?: () => number;
};

const SOURCE = "@absolutejs/agency";
const MINUTE = 60_000;
const DEFAULT_WINDOW_MS = 15 * MINUTE;
const DEFAULT_GRACE_MS = 2 * MINUTE;
const DEFAULT_FAIL_AFTER = 3;
/* Half of them failing is broken, even when others get through. */
const BROKEN_SHARE = 0.5;
const ATTEMPTS_TO_JUDGE = 5;

/* Refused credentials or missing tables stop everything until fixed. */
const LASTING: readonly AgencyHealthEvent["kind"][] = ["credentials", "schema"];
const REASONS: Partial<Record<AgencyFailureKind, string>> = {
  invalid: ": it returns values Agency can't use",
  busy: ": it is rate limiting or out of capacity",
  conflict: ": writes keep colliding",
  credentials: ": it refuses the app's credentials",
  down: ": it can't be reached",
  full: ": it is out of space",
  permission: ": it refuses the app's role",
  readonly: ": it only accepts reads",
  rejected: ": it refuses the request",
  schema: ": its tables are missing or out of date",
  timeout: ": it doesn't answer in time",
};

const verdict = (
  status: HealthStatus,
  message: string,
  observed?: Record<string, unknown>,
): CheckResult => ({ message, status, ...(observed && { observed }) });

const failuresInRow = (events: readonly AgencyHealthEvent[]) =>
  events.slice(events.findLastIndex((event) => event.ok) + 1);

const plural = (count: number, one: string, many: string) =>
  `${count} ${count === 1 ? one : many}`;
const times = (count: number) => plural(count, "time", "times");

const reason = (events: readonly AgencyHealthEvent[]) => {
  const [first] = events;
  return first &&
    first.kind !== "success" &&
    events.every((event) => event.kind === first.kind)
    ? (REASONS[first.kind] ?? "")
    : "";
};

export const createAgencyHealthChecks = (
  options: AgencyHealthOptions = {},
): HealthCheckDefinition[] => {
  const now = options.now ?? Date.now;
  const createdAt = now();
  const windowMs = options.windowMs ?? DEFAULT_WINDOW_MS;
  const failAfter = options.failAfter ?? DEFAULT_FAIL_AFTER;
  const graceMs = options.graceMs ?? DEFAULT_GRACE_MS;
  const excluded = new Set(options.exclude ?? []);
  const inWindow = `in the last ${Math.round(windowMs / MINUTE)} min`;

  const graced = (result: CheckResult): CheckResult =>
    result.status !== "pass" && now() - createdAt < graceMs
      ? verdict("pass", `Starting: ${result.message}`, {
          ...result.observed,
          wouldBe: result.status,
        })
      : result;

  const checks: HealthCheckDefinition[] = [];
  const add = (
    name: AgencyHealthCheckName,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    check: () => CheckResult | Promise<CheckResult>,
  ) => {
    if (excluded.has(name)) return;
    const audience =
      options.describe?.[name]?.audience ?? description.audience ?? "team";
    checks.push({
      check: async () => graced(await check()),
      describe: {
        impact: "degraded",
        ...(options.group && audience === "public" && { group: options.group }),
        ...description,
        ...options.describe?.[name],
        audience,
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  };

  /* Each part is judged by itself, so one that always fails can't hide behind
   * the others. */
  const judge = (
    series: AgencyHealthSeries,
    words: { failed: string; working: string },
    settings: { quiet?: AgencyFailureKind; share?: number } = {},
  ) => {
    const since = now() - windowMs;
    const tolerated = settings.share ?? 0;
    const events = agencyHealthEvents(series).filter(
      (event) => event.at >= since,
    );
    const byPart = Map.groupBy(events, (event) => event.key);
    const parts = [...byPart].map(([key, own]) => {
      const counts = agencyCounts(series, key, since);
      return {
        counts,
        failures: own.filter((event) => !event.ok),
        key,
        row: failuresInRow(own),
        share: counts.failed / Math.max(1, counts.failed + counts.ok),
      };
    });
    const worst = parts.toSorted((a, b) => b.row.length - a.row.length);
    const observed = {
      failing: parts
        .filter((part) => part.failures.length > 0)
        .map((part) => part.key),
      failures: parts.reduce((sum, part) => sum + part.counts.failed, 0),
      failuresInRow: worst[0]?.row.length ?? 0,
      successes: parts.reduce((sum, part) => sum + part.counts.ok, 0),
      windowMs,
    };
    const stays = worst.find(({ row }) => {
      const last = row.at(-1);
      return last !== undefined && LASTING.includes(last.kind);
    });
    if (stays)
      return verdict(
        "fail",
        `${words.failed}${reason(stays.row.slice(-1))}`,
        observed,
      );
    const [longest] = worst;
    if (longest && longest.row.length >= failAfter)
      return verdict(
        "fail",
        `${words.failed} ${times(longest.row.length)} in a row${reason(longest.row)}`,
        observed,
      );
    const message = (part: (typeof parts)[number]) =>
      `${words.failed} ${times(part.counts.failed)} ${inWindow}${reason(part.failures)}`;
    const broken = parts.find(
      ({ counts, share }) =>
        counts.failed + counts.ok >= ATTEMPTS_TO_JUDGE && share >= BROKEN_SHARE,
    );
    if (broken) return verdict("fail", message(broken), observed);
    // A quiet kind only counts in a row or as a broken share: anyone can
    // send one forged request.
    const some = parts.find(
      ({ failures, share }) =>
        failures.some((event) => event.kind !== settings.quiet) &&
        share >= tolerated,
    );
    if (some) return verdict("warn", message(some), observed);
    return verdict("pass", words.working, observed);
  };

  const part = (
    name: AgencyHealthCheckName,
    series: AgencyHealthSeries,
    description: Omit<HealthDescription, "impact"> &
      Partial<Pick<HealthDescription, "impact">>,
    words: { failed: string; working: string },
    settings?: { quiet?: AgencyFailureKind },
  ) =>
    add(name, { impact: "partial_outage", ...description }, () =>
      judge(series, words, settings),
    );

  part(
    "agency_store",
    "store",
    {
      summary:
        "The action store fails, so actions can't be requested, approved, leased or receipted. Missing tables fail at once.",
      title: "Agency action store",
    },
    {
      failed: "The action store failed",
      working: "The action store answers",
    },
  );

  part(
    "agency_policy",
    "policy",
    {
      summary:
        "The policy decision point (an AuthZEN endpoint or your own) fails or times out, so no action can be decided. A deny decision doesn't count; a refused key fails at once.",
      title: "Agency policy decisions",
    },
    {
      failed: "Policy evaluation failed",
      working: "Policy decisions answer",
    },
  );

  part(
    "agency_events",
    "events",
    {
      summary:
        "The event sink fails. Agency awaits it, so each failure also fails the request, approval, lease or receipt that emitted it.",
      title: "Agency event sink",
    },
    {
      failed: "Emitting Agency events failed",
      working: "Agency events are delivered",
    },
  );

  part(
    "agency_control",
    "control",
    {
      summary:
        "The kill-switch store or a control source's inventory fails. When the store fails, no agent can be checked as active, so every action fails.",
      title: "Agency control plane",
    },
    {
      failed: "The control plane failed",
      working: "The control plane answers",
    },
  );

  part(
    "agency_delegations",
    "delegations",
    {
      summary:
        "The delegation store fails, so delegations can't be granted, attenuated or checked, and delegated actions fail.",
      title: "Agency delegations",
    },
    {
      failed: "The delegation store failed",
      working: "The delegation store answers",
    },
  );

  part(
    "agency_handoff",
    "handoff",
    {
      summary:
        "The handoff signer, verifier or replay store fails, so agents can't hand work to each other. A handoff that doesn't verify doesn't count.",
      title: "Agency handoffs",
    },
    {
      failed: "Agent handoffs failed",
      working: "Agent handoffs answer",
    },
  );

  /* A kill switch fails closed at once, but each source must also revoke what
   * the agent holds there. A source whose last revoke failed may still honour
   * the agent's tokens, so it fails until a later revoke there succeeds. */
  if (!excluded.has("agency_revocation")) {
    const name: AgencyHealthCheckName = "agency_revocation";
    checks.push({
      check: () => {
        const latest = new Map(
          agencyRevocations().map((event) => [event.key, event]),
        );
        const unrevoked = [...latest]
          .filter(([, event]) => !event.ok)
          .map(([source]) => source)
          .toSorted();
        const observed = { sources: latest.size, unrevoked };
        return unrevoked.length === 0
          ? verdict(
              "pass",
              latest.size === 0
                ? "No agent has been revoked"
                : "Every control source revoked the last disabled agent",
              observed,
            )
          : verdict(
              "fail",
              `The ${unrevoked.join(", ")} control ${unrevoked.length === 1 ? "source" : "sources"} didn't revoke a disabled agent's access${reason(
                unrevoked.flatMap((source) => {
                  const event = latest.get(source);
                  return event ? [event] : [];
                }),
              )}; ${unrevoked.length === 1 ? "it" : "they"} may still honour its tokens`,
              observed,
            );
      },
      describe: {
        impact: "degraded",
        summary:
          "A control source failed to revoke what a disabled agent holds there (tokens, sessions, keys). The kill switch still blocks the agent in Agency, but that source may still honour its credentials until a revoke there succeeds.",
        title: "Agency revocation",
        ...(options.group &&
          options.describe?.[name]?.audience === "public" && {
            group: options.group,
          }),
        ...options.describe?.[name],
        audience: options.describe?.[name]?.audience ?? "team",
        source: SOURCE,
      },
      kind: "readiness",
      name,
    });
  }

  return checks;
};
