/**
 * Agency refused the request because it broke a rule: the agent is
 * disabled, the action is outside its delegation, the approval or lease has
 * expired or was already used, the action was denied or rejected, or a
 * handoff doesn't verify. Agency working as intended, not failing; health
 * checks and callers can tell the two apart with `instanceof` or
 * `code === "agency-refused"`. The message says which rule.
 */
export class AgencyRefusedError extends Error {
  readonly code = "agency-refused";
  constructor(message: string) {
    super(message);
    this.name = "AgencyRefusedError";
  }
}
