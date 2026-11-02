import { createPublicKey, verify } from "node:crypto";
import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";

import { createSpaceCredentialHeaders, p256DidKey } from "./space-credential.js";

describe("Space credential key binding", () => {
  it("encodes the P-256 generator as a compressed multicodec did:key", async () => {
    const raw = Buffer.from(
      "04" +
      "6b17d1f2e12c4247f8bce6e563a440f277037d812deb33a0f4a13945d898c296" +
      "4fe342e2fe1a7f9b8ee7eb4a7c0f9e162bce33576b315ececbb6406837bf51f5",
      "hex",
    );
    const key = await crypto.subtle.importKey("raw", raw, { name: "ECDSA", namedCurve: "P-256" }, true, ["verify"]);
    expect(await p256DidKey(key)).toBe("did:key:zDnaepsL7AXenJkVYdkh5KuKsSU7Ykh7kyXaLLU7auN9FWSiZ");
  });

  it("signs exactly the credential and audience using RFC 9421 and 64-byte P1363 ECDSA", async () => {
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const headers = await createSpaceCredentialHeaders("test-credential", "did:plc:alice", pair.privateKey);
    expect(headers.authorization).toBe("Atproto-Space-Credential test-credential");
    expect(headers["atproto-space-audience"]).toBe("did:plc:alice");
    expect(headers["signature-input"]).toBe('atproto-space-credential=("authorization" "atproto-space-audience");tag="atproto-space-credential"');
    const signature = Buffer.from(headers.signature!.slice("atproto-space-credential=:".length, -1), "base64");
    expect(signature.length).toBe(64);
    const jwk = await crypto.subtle.exportKey("jwk", pair.publicKey);
    const publicKey = createPublicKey({ key: { kty: "EC", crv: "P-256", x: jwk.x!, y: jwk.y! }, format: "jwk" });
    const base = '"authorization": Atproto-Space-Credential test-credential\n' +
      '"atproto-space-audience": did:plc:alice\n' +
      '"@signature-params": ("authorization" "atproto-space-audience");tag="atproto-space-credential"';
    const verifyBase = (value: string) => verify("sha256", Buffer.from(value), { key: publicKey, dsaEncoding: "ieee-p1363" }, signature);
    expect(verifyBase(base)).toBe(true);
    expect(verifyBase(base.replace("did:plc:alice", "did:plc:mallory"))).toBe(false);
    expect(verifyBase(base.replace("test-credential", "other-credential"))).toBe(false);
  });
});
