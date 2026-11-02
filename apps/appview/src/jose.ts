import type { SessionClaims } from "./types.js";

const encoder = new TextEncoder();

export function base64url(input: Uint8Array): string {
  let binary = "";
  for (const byte of input) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decode(value: string): Uint8Array {
  const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
  const binary = atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "="));
  return Uint8Array.from(binary, (char) => char.charCodeAt(0));
}

function encodedJson(value: unknown): string {
  return base64url(encoder.encode(JSON.stringify(value)));
}

export async function sha256(value: string | Uint8Array): Promise<Uint8Array> {
  const bytes = typeof value === "string" ? encoder.encode(value) : value;
  return new Uint8Array(await crypto.subtle.digest("SHA-256", Uint8Array.from(bytes).buffer));
}

export async function createSessionToken(claims: SessionClaims, secret: string): Promise<string> {
  const header = encodedJson({ alg: "HS256", typ: "JWT" });
  const payload = encodedJson(claims);
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  const signature = new Uint8Array(await crypto.subtle.sign("HMAC", key, encoder.encode(`${header}.${payload}`)));
  return `${header}.${payload}.${base64url(signature)}`;
}

export async function verifySessionToken(token: string, secret: string, issuer: string): Promise<SessionClaims | undefined> {
  const [header, payload, signature, extra] = token.split(".");
  if (header === undefined || payload === undefined || signature === undefined || extra !== undefined) return undefined;
  const key = await crypto.subtle.importKey("raw", encoder.encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
  if (!(await crypto.subtle.verify("HMAC", key, Uint8Array.from(decode(signature)).buffer, encoder.encode(`${header}.${payload}`)))) return undefined;
  try {
    const claims = JSON.parse(new TextDecoder().decode(decode(payload))) as SessionClaims;
    if (claims.iss !== issuer || claims.exp <= Math.floor(Date.now() / 1000) || !Array.isArray(claims.spaces)) return undefined;
    return claims;
  } catch { return undefined; }
}

export async function importPrivateKey(jwk: JsonWebKey): Promise<CryptoKey> {
  return crypto.subtle.importKey("jwk", jwk, { name: "ECDSA", namedCurve: "P-256" }, false, ["sign"]);
}
