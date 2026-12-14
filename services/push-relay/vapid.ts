import { createPublicKey, verify } from "node:crypto";

function decode(value: string) {
  const data = Buffer.from(value, "base64url");
  if (!value || data.toString("base64url") !== value)
    throw new Error("Invalid encoding");
  return data;
}

export function publicKey(value: string) {
  const bytes = decode(value);
  if (bytes.length !== 65 || bytes[0] !== 4) throw new Error("Invalid point");
  return createPublicKey({
    format: "jwk",
    key: {
      kty: "EC",
      crv: "P-256",
      x: bytes.subarray(1, 33).toString("base64url"),
      y: bytes.subarray(33).toString("base64url"),
    },
  });
}

// RFC 8292 restricted subscriptions. Only the stored public key is authoritative.
export function authorized(
  header: string | null,
  bound: string,
  origin: string,
  now: number,
) {
  try {
    if (!header || header.length > 4096 || !/^vapid +/i.test(header))
      return false;
    const params = new Map<string, string>();
    for (const field of header.replace(/^vapid +/i, "").split(",")) {
      const match = /^\s*([\w-]+)\s*=\s*([\w.-]+)\s*$/.exec(field);
      if (!match || params.has(match[1])) return false;
      params.set(match[1], match[2]);
    }
    if (params.get("k") !== bound) return false;
    const parts = params.get("t")?.split(".");
    if (parts?.length !== 3) return false;
    const [h, p, s] = parts;
    const meta = JSON.parse(decode(h).toString());
    const { aud, exp } = JSON.parse(decode(p).toString());
    return (
      meta.alg === "ES256" &&
      meta.crit === undefined &&
      aud === origin &&
      Number.isSafeInteger(exp) &&
      exp > now &&
      exp <= now + 86400 &&
      verify(
        "sha256",
        Buffer.from(h + "." + p),
        { key: publicKey(bound), dsaEncoding: "ieee-p1363" },
        decode(s),
      )
    );
  } catch {
    return false;
  }
}
