import { base58btc } from "multiformats/bases/base58";

const encoder = new TextEncoder();
const signatureParameters = '("authorization" "atproto-space-audience");tag="atproto-space-credential"';

/** Encode the compressed P-256 public key with the p256-pub multicodec (0x1200). */
export async function p256DidKey(publicKey: CryptoKey): Promise<string> {
  const raw = new Uint8Array(await crypto.subtle.exportKey("raw", publicKey));
  if ((publicKey.algorithm as KeyAlgorithm & { namedCurve?: string }).namedCurve !== "P-256" || raw.length !== 65 || raw[0] !== 4) {
    throw new TypeError("Expected a P-256 public key.");
  }
  const compressed = Uint8Array.from([0x80, 0x24, 2 | (raw[64]! & 1), ...raw.slice(1, 33)]);
  return `did:key:${base58btc.encode(compressed)}`;
}

/** RFC 9421 signature bound to the space credential and receiving account DID. */
export async function createSpaceCredentialHeaders(
  credential: string,
  audience: string,
  privateKey: CryptoKey,
): Promise<Record<string, string>> {
  const authorization = `Atproto-Space-Credential ${credential}`;
  const base = [
    `"authorization": ${authorization}`,
    `"atproto-space-audience": ${audience}`,
    `"@signature-params": ${signatureParameters}`,
  ].join("\n");
  // Web Crypto ECDSA produces the required 64-byte IEEE P1363 r || s encoding.
  const signature = new Uint8Array(await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" }, privateKey, encoder.encode(base),
  ));
  return {
    authorization,
    "atproto-space-audience": audience,
    "signature-input": `atproto-space-credential=${signatureParameters}`,
    signature: `atproto-space-credential=:${btoa(String.fromCharCode(...signature))}:`,
  };
}
