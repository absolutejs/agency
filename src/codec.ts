import { isDeepStrictEqual } from "node:util";
export type AgencyCodec = {
  seal(context: string, value: unknown): Promise<string>;
  open(context: string, sealed: string): Promise<unknown>;
};
/** Use separate key rings for separate trust domains. Retain decrypt keys during rotation. */
export function createAgencyWebCryptoCodec({
  activeKeyId,
  keys,
}: {
  activeKeyId: string;
  keys: ReadonlyMap<string, CryptoKey>;
}): AgencyCodec {
  const ring = new Map(keys);
  const requireValid = (x: unknown) => {
    if (!x) throw Error("Agency storage protection failed");
  };
  requireValid(ring.has(activeKeyId));
  for (const [id, key] of ring) {
    requireValid(
      typeof id === "string" &&
        /^[A-Za-z0-9_-]{1,80}$/.test(id) &&
        key?.type === "secret" &&
        key.extractable === false &&
        key.algorithm.name === "AES-GCM" &&
        (key.algorithm as AesKeyAlgorithm).length === 256 &&
        key.usages.includes("decrypt") &&
        (id !== activeKeyId || key.usages.includes("encrypt")),
    );
  }
  const params = (id: string, context: string, iv: Uint8Array<ArrayBuffer>) => {
    requireValid(
      typeof context === "string" && context.length && context.length <= 8192,
    );
    return {
      name: "AES-GCM",
      iv,
      additionalData: new TextEncoder().encode(
        JSON.stringify(["agency.storage.v1", id, context]),
      ),
      tagLength: 128,
    };
  };
  return {
    async seal(context, value) {
      try {
        const json = JSON.stringify(value);
        requireValid(
          typeof json === "string" &&
            Buffer.byteLength(json) <= 4194304 &&
            isDeepStrictEqual(JSON.parse(json), value),
        );
        const iv = crypto.getRandomValues(new Uint8Array(12));
        const result = await crypto.subtle.encrypt(
          params(activeKeyId, context, iv),
          ring.get(activeKeyId)!,
          new TextEncoder().encode(json),
        );
        return [
          "a1",
          activeKeyId,
          Buffer.from(iv).toString("base64url"),
          Buffer.from(result).toString("base64url"),
        ].join(".");
      } catch {
        throw Error("Agency storage protection failed");
      }
    },
    async open(context, sealed) {
      try {
        requireValid(typeof sealed === "string" && sealed.length <= 6000000);
        const [version, id = "", nonce = "", payload = "", ...rest] =
          sealed.split(".");
        requireValid(
          version === "a1" &&
            !rest.length &&
            ring.has(id) &&
            nonce.length === 16 &&
            payload.length > 21,
        );
        const iv = Buffer.from(nonce, "base64url"),
          data = Buffer.from(payload, "base64url");
        requireValid(
          iv.length === 12 &&
            data.length <= 4194320 &&
            iv.toString("base64url") === nonce &&
            data.toString("base64url") === payload,
        );
        const bytes = await crypto.subtle.decrypt(
          params(id, context, new Uint8Array(iv)),
          ring.get(id)!,
          new Uint8Array(data),
        );
        return JSON.parse(
          new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        );
      } catch {
        throw Error("Agency storage protection failed");
      }
    },
  };
}
