// Package-owned offline checks. Only static call metadata is inspected.
const targets = [
  {
    from: "@absolutejs/agency",
    name: "createAgentDelegationAuthority",
    methods: ["issue", "delegate"],
  },
];
function inspect(input, { absent, unknown }) {
  function delegation(r, c) {
    if (!c.method) {
      callbacks(r, "store", ["get", "save", "listForAgent", "revokeTree"]);
      r.text("audience");
      r.callback("now", true);
      r.limit("maxDepth", 0);
      return;
    }
    const i = c.method === "delegate" ? 1 : 0;
    const read = (key) => c.argumentLiteral(i, key);
    if (i) {
      stringField(r, c.argumentLiteral(0), "parent delegation ID");
      if (c.receiverLiteral?.("maxDepth") === 0)
        r.errors.add("Delegation depth is zero");
    }
    for (const key of ["audience", "issuerAgentId", "subjectAgentId", "userId"])
      stringField(r, read(key), key);
    const audience = c.receiverLiteral?.("audience");
    if (
      typeof audience === "string" &&
      typeof read("audience") === "string" &&
      audience !== read("audience")
    )
      r.errors.add("Delegation audience mismatch");
    if (read("parentDelegationId") === unknown)
      r.pending.add("parentDelegationId");
    else if (read("parentDelegationId") !== absent)
      r.errors.add("Supply the parent only as the first argument of delegate");
    for (const key of ["scopes", "effects", "resourceTypes", "resourceIds"]) {
      if (key === "resourceIds" && read(key) === absent) continue;
      const items = c.argumentMembers?.(i, key, "list");
      if (!items && read(key) === unknown) r.pending.add(key);
      else if (!items || (!items.length && key !== "resourceIds"))
        r.errors.add("Supply a nonempty " + key + " list");
      for (const item of items ?? [])
        stringField(r, item.literal("$self"), key);
    }
    const expiry = read("expiresAt");
    if (expiry === unknown) r.pending.add("expiresAt");
    else if (
      typeof expiry !== "number" ||
      !Number.isSafeInteger(expiry) ||
      expiry <= 0
    )
      r.errors.add("Invalid expiry timestamp");
    if (read("spendLimit") !== absent) {
      const amount = read("spendLimit.amountMinor");
      if (amount === unknown) r.pending.add("spendLimit");
      else if (
        typeof amount !== "number" ||
        !Number.isSafeInteger(amount) ||
        amount < 0
      )
        r.errors.add("Invalid spend limit");
      stringField(
        r,
        read("spendLimit.currency"),
        "spend currency",
        /^[A-Z]{3}$/,
      );
    }
  }
  function callbacks(r, key, names) {
    if (r.object(key)) for (const name of names) r.callback(key + "." + name);
  }
  function stringField(r, v, key, pattern) {
    if (v === unknown) r.pending.add(key);
    else if (
      typeof v !== "string" ||
      !v.trim() ||
      (pattern && !pattern.test(v))
    )
      r.errors.add("Invalid " + key);
  }
  delegation(input, input.call);
}
export default {
  contract: 1,
  check(context) {
    if (!context.reviewSource)
      return [
        {
          id: "source",
          label: "agency diagnostics",
          status: "skip",
          detail: "Use Doctor 0.147.0 or later for package source checks.",
        },
      ];
    return context.reviewSource(targets, inspect);
  },
};
