import { test, expect } from "bun:test";
import { createECDH, hkdfSync, createCipheriv } from "node:crypto";

// RFC 8291 section 5 and Appendix A. Fixed ephemeral key and salt for this test only.
test("RFC 8291 sender derives the published single aes128gcm record", () => {
  const b = (s: string) => Buffer.from(s, "base64url");
  const sender = createECDH("prime256v1");
  sender.setPrivateKey(b("yfWPiYE-n46HLnH0KqZOF1fJJU3MYrct3AELtAQ-oRw"));
  const receiver = b(
    "BCVxsr7N_eNgVRqvHtD0zTZsEc6-VV-JvLexhqUzORcxaOzi6-AYWXvTBHm4bjyPjs7Vd8pZGH6SRpkNtoIAiw4",
  );
  const salt = b("DGv6ra1nlYgDCS1FRnbzlw");
  const info = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    receiver,
    sender.getPublicKey(),
  ]);
  const ikm = Buffer.from(
    hkdfSync(
      "sha256",
      sender.computeSecret(receiver),
      b("BTBZMqHH6r4Tts7J_aSIgg"),
      info,
      32,
    ),
  );
  const derive = (label: string, n: number) =>
    Buffer.from(
      hkdfSync("sha256", ikm, salt, "Content-Encoding: " + label + "\0", n),
    );
  const cipher = createCipheriv(
    "aes-128-gcm",
    derive("aes128gcm", 16),
    derive("nonce", 12),
  );
  const result = Buffer.concat([
    salt,
    Buffer.from([0, 0, 16, 0, 65]),
    sender.getPublicKey(),
    cipher.update("When I grow up, I want to be a watermelon\x02"),
    cipher.final(),
    cipher.getAuthTag(),
  ]);
  expect(result.toString("base64url")).toBe(
    "DGv6ra1nlYgDCS1FRnbzlwAAEABBBP4z9KsN6nGRTbVYI_c7VJSPQTBtkgcy27mlmlMoZIIgDll6e3vCYLocInmYWAmS6TlzAC8wEqKK6PBru3jl7A_yl95bQpu6cVPTpK4Mqgkf1CXztLVBSt2Ks3oZwbuwXPXLWyouBWLVWGNWQexSgSxsj_Qulcy4a-fN",
  );
});
