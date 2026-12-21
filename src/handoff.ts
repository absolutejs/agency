import { AgencyRefusedError } from "./errors";
import { canonicalJson } from "./canonical";
import type { Money } from "./types";
import { recordAgencyCall } from "./healthLog";

export type AgentHandoffClaims = {
  action: string;
  audience: string;
  delegationId: string;
  expiresAt: number;
  handoffId: string;
  inputDigest: string;
  issuedAt: number;
  issuerAgentId: string;
  nonce: string;
  parentActionId?: string;
  scopes: ReadonlyArray<string>;
  spendLimit?: Money;
  subjectAgentId: string;
  userId: string;
  version: "absolute.agent-handoff/1";
};

export type SignedAgentHandoff = {
  algorithm: string;
  claims: AgentHandoffClaims;
  keyId: string;
  signature: string;
};

/** KMS/HSM-ready signing seam. Providers receive canonical bytes and return
 * raw signature bytes; private key material never needs to enter Agency. */
export type HandoffSigner = {
  algorithm: string;
  keyId: string;
  sign: (payload: Uint8Array) => Promise<Uint8Array>;
};

/** Verification is independently resolved so services can use a public JWKS,
 * trust store, or KMS verify API without sharing the signing provider. */
export type HandoffVerifier = {
  verify: (input: {
    algorithm: string;
    keyId: string;
    payload: Uint8Array;
    signature: Uint8Array;
  }) => Promise<boolean>;
};

export type HandoffReplayStore = {
  consume: (nonce: string, expiresAt: number) => Promise<boolean>;
};

const encode = (value: ArrayBuffer | Uint8Array) =>
  btoa(
    String.fromCharCode(
      ...(value instanceof Uint8Array ? value : new Uint8Array(value)),
    ),
  )
    .replaceAll("+", "-")
    .replaceAll("/", "_")
    .replace(/=+$/, "");

const decode = (value: string) => {
  const padded = value.replaceAll("-", "+").replaceAll("_", "/");
  const raw = atob(padded + "=".repeat((4 - (padded.length % 4)) % 4));
  return Uint8Array.from(raw, (character) => character.charCodeAt(0));
};

const payloadFor = (claims: AgentHandoffClaims, keyId: string) =>
  new TextEncoder().encode(canonicalJson({ claims, keyId }));

const keyBytes = (key: string | Uint8Array) =>
  typeof key === "string" ? new TextEncoder().encode(key) : key;

const constantTimeEqual = (left: Uint8Array, right: Uint8Array) => {
  if (left.length !== right.length) return false;
  let difference = 0;
  for (let index = 0; index < left.length; index += 1)
    difference |= (left[index] ?? 0) ^ (right[index] ?? 0);
  return difference === 0;
};

const sign = async (
  claims: AgentHandoffClaims,
  keyId: string,
  key: string | Uint8Array,
) => {
  const rawKey = Uint8Array.from(keyBytes(key));
  const cryptoKey = await crypto.subtle.importKey(
    "raw",
    rawKey.buffer,
    { hash: "SHA-256", name: "HMAC" },
    false,
    ["sign"],
  );
  return encode(
    await crypto.subtle.sign("HMAC", cryptoKey, payloadFor(claims, keyId)),
  );
};

export const signAgentHandoffWith = async ({
  claims,
  signer,
}: {
  claims: Omit<AgentHandoffClaims, "version">;
  signer: HandoffSigner;
}): Promise<SignedAgentHandoff> => {
  const versioned: AgentHandoffClaims = {
    ...claims,
    version: "absolute.agent-handoff/1",
  };
  const signature = await recordAgencyCall("handoff", "signer.sign", () =>
    signer.sign(payloadFor(versioned, signer.keyId)),
  );
  return {
    algorithm: signer.algorithm,
    claims: versioned,
    keyId: signer.keyId,
    signature: encode(signature),
  };
};

export const verifyAgentHandoffWith = async ({
  expectedAudience,
  handoff,
  now = Date.now,
  replayStore,
  verifier,
}: {
  expectedAudience: string;
  handoff: SignedAgentHandoff;
  now?: () => number;
  replayStore: HandoffReplayStore;
  verifier: HandoffVerifier;
}) => {
  if (handoff.claims.version !== "absolute.agent-handoff/1")
    throw new AgencyRefusedError("Unsupported handoff version");
  if (handoff.claims.audience !== expectedAudience)
    throw new AgencyRefusedError("Agent handoff audience mismatch");
  if (handoff.claims.expiresAt <= now())
    throw new AgencyRefusedError("Agent handoff has expired");
  if (
    !(await recordAgencyCall("handoff", "verifier.verify", () =>
      verifier.verify({
        algorithm: handoff.algorithm,
        keyId: handoff.keyId,
        payload: payloadFor(handoff.claims, handoff.keyId),
        signature: decode(handoff.signature),
      }),
    ))
  ) {
    throw new AgencyRefusedError("Invalid agent handoff signature");
  }
  if (
    !(await recordAgencyCall("handoff", "replay-store.consume", () =>
      replayStore.consume(handoff.claims.nonce, handoff.claims.expiresAt),
    ))
  ) {
    throw new AgencyRefusedError("Agent handoff has already been consumed");
  }
  return structuredClone(handoff.claims);
};

export const signAgentHandoff = async ({
  claims,
  key,
  keyId,
}: {
  claims: Omit<AgentHandoffClaims, "version">;
  key: string | Uint8Array;
  keyId: string;
}): Promise<SignedAgentHandoff> => {
  const versioned: AgentHandoffClaims = {
    ...claims,
    version: "absolute.agent-handoff/1",
  };
  return {
    algorithm: "HS256",
    claims: versioned,
    keyId,
    signature: await sign(versioned, keyId, key),
  };
};

export const verifyAgentHandoff = async ({
  expectedAudience,
  handoff,
  key,
  now = Date.now,
  replayStore,
}: {
  expectedAudience: string;
  handoff: SignedAgentHandoff;
  key: string | Uint8Array;
  now?: () => number;
  replayStore: HandoffReplayStore;
}) => {
  if (handoff.algorithm !== "HS256")
    throw new AgencyRefusedError("Unsupported handoff algorithm");
  if (handoff.claims.version !== "absolute.agent-handoff/1")
    throw new AgencyRefusedError("Unsupported handoff version");
  if (handoff.claims.audience !== expectedAudience)
    throw new AgencyRefusedError("Agent handoff audience mismatch");
  if (handoff.claims.expiresAt <= now())
    throw new AgencyRefusedError("Agent handoff has expired");
  const expected = await sign(handoff.claims, handoff.keyId, key);
  const actualBytes = new TextEncoder().encode(handoff.signature);
  const expectedBytes = new TextEncoder().encode(expected);
  if (!constantTimeEqual(actualBytes, expectedBytes))
    throw new AgencyRefusedError("Invalid agent handoff signature");
  if (
    !(await recordAgencyCall("handoff", "replay-store.consume", () =>
      replayStore.consume(handoff.claims.nonce, handoff.claims.expiresAt),
    ))
  )
    throw new AgencyRefusedError("Agent handoff has already been consumed");

  return structuredClone(handoff.claims);
};

export const createMemoryHandoffReplayStore = (
  now: () => number = Date.now,
): HandoffReplayStore => {
  const nonces = new Map<string, number>();
  return {
    consume: async (nonce, expiresAt) => {
      for (const [storedNonce, expiry] of nonces)
        if (expiry <= now()) nonces.delete(storedNonce);
      if (nonces.has(nonce)) return false;
      nonces.set(nonce, expiresAt);
      return true;
    },
  };
};

export const attenuateAgentHandoff = (
  parent: AgentHandoffClaims,
  child: Omit<AgentHandoffClaims, "version">,
) => {
  if (child.userId !== parent.userId)
    throw new AgencyRefusedError("Agent handoff cannot change users");
  if (child.expiresAt > parent.expiresAt)
    throw new AgencyRefusedError("Agent handoff cannot extend expiry");
  if (child.scopes.some((scope) => !parent.scopes.includes(scope)))
    throw new AgencyRefusedError("Agent handoff cannot escalate scopes");
  if (parent.spendLimit !== undefined) {
    if (
      child.spendLimit === undefined ||
      child.spendLimit.currency !== parent.spendLimit.currency ||
      child.spendLimit.amountMinor > parent.spendLimit.amountMinor
    )
      throw new AgencyRefusedError("Agent handoff cannot escalate spend");
  }

  return child;
};
