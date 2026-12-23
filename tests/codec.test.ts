import { test, expect } from "bun:test";
import { createAgencyWebCryptoCodec } from "../src";
const key = (extractable = false) =>
  crypto.subtle.generateKey({ name: "AES-GCM", length: 256 }, extractable, [
    "encrypt",
    "decrypt",
  ]) as Promise<CryptoKey>;
test("Agency results and requests have independent object contexts across rotation", async () => {
  const keys = new Map([["first", await key()]]);
  const old = createAgencyWebCryptoCodec({ activeKeyId: "first", keys });
  const value = { private: "synthetic body" };
  const first = await old.seal("request:one", value);
  expect(first).not.toContain(value.private);
  expect(await old.seal("request:one", value)).not.toBe(first);
  keys.set("next", await key());
  const next = createAgencyWebCryptoCodec({ activeKeyId: "next", keys });
  expect(await next.open("request:one", first)).toEqual(value);
  await expect(next.open("result:one", first)).rejects.toThrow();
  await expect(next.open("request:one", first + "!")).rejects.toThrow();
  await expect(
    old.open("request:one", await next.seal("request:one", value)),
  ).rejects.toThrow();
  const raw = await key(true);
  expect(() =>
    createAgencyWebCryptoCodec({
      activeKeyId: "x",
      keys: new Map([["x", raw]]),
    }),
  ).toThrow();
  await expect(next.seal("x", { missing: undefined })).rejects.toThrow();
});
