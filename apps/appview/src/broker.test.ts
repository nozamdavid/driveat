import { ECDH, createPublicKey, verify } from "node:crypto";
import { Buffer } from "node:buffer";
import { CID } from "multiformats/cid";
import { base58btc } from "multiformats/bases/base58";
import { sha256 } from "multiformats/hashes/sha2";
import { afterEach, describe, expect, it, vi } from "vitest";

import { SpaceCredentialBroker } from "./broker.js";
import { base64url } from "./jose.js";
import type { CredentialState } from "./types.js";

const authority = "did:web:spaces.example";
const repo = "did:web:alice.example";
const space = `at://${authority}/space/am.noz.atgallery.alpha.personalLibrary/library`;
const delegationToken = "single-use-delegation-token";
const bytes = new TextEncoder().encode("private image bytes");

function harness(options: { claims?: Record<string, unknown>; exchangeError?: string; redirectExchange?: boolean; redirectBlob?: boolean } = {}) {
  const values = new Map<string, CredentialState>();
  const storage = {
    get: vi.fn(async (key: string) => values.get(key)),
    put: vi.fn(async (key: string, value: CredentialState) => { values.set(key, value); }),
    delete: vi.fn(async (key: string) => values.delete(key)),
    setAlarm: vi.fn(async () => {}),
  };
  const broker = new SpaceCredentialBroker({ storage } as unknown as DurableObjectState);
  const fetcher = vi.fn<typeof fetch>(async (input, init) => {
    // Cloudflare Workers only implements follow/manual, unlike Node's fetch.
    if (init?.redirect === "error") throw new TypeError('Invalid redirect value, must be one of "follow" or "manual"');
    const url = String(input);
    if (url.endsWith("/.well-known/did.json")) {
      const isAuthority = url.includes("spaces.example");
      return Response.json({ service: [
        { id: "#atproto_space_host", serviceEndpoint: "https://obsolete.example" },
        { id: "#atproto_pds", serviceEndpoint: isAuthority ? "https://space-pds.example" : "https://repo-pds.example" },
      ] });
    }
    if (url.endsWith("/xrpc/com.atproto.space.getSpaceCredential")) {
      if (options.redirectExchange) return new Response(null, { status: 307, headers: { location: "https://redirect.example" } });
      if (options.exchangeError) return Response.json({ error: options.exchangeError }, { status: 403 });
      const body = JSON.parse(String(init?.body)) as { credentialKid: string };
      const now = Math.floor(Date.now() / 1000);
      const header = base64url(new TextEncoder().encode(JSON.stringify({ typ: "atproto-space-credential+jwt", alg: "ES256", kid: "#atproto" })));
      const payload = base64url(new TextEncoder().encode(JSON.stringify({
        iss: authority, sub: space, cnf: { kid: body.credentialKid }, iat: now, exp: now + 600, jti: "test-id", ...options.claims,
      })));
      return Response.json({ credential: `${header}.${payload}.test-signature` });
    }
    if (url.startsWith("https://repo-pds.example/xrpc/com.atproto.space.getBlob?")) {
      if (options.redirectBlob) return new Response(null, { status: 302, headers: { location: "https://redirect.example" } });
      return new Response(bytes, { headers: { "content-type": "image/webp" } });
    }
    throw new Error(`Unexpected request: ${url}`);
  });
  vi.stubGlobal("fetch", fetcher);
  const bootstrap = () => broker.fetch(new Request("https://broker/bootstrap", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ space, delegationToken, clientAttestation: "app-attestation" }),
  }));
  return { broker, values, storage, fetcher, bootstrap };
}

afterEach(() => { vi.unstubAllGlobals(); });

describe("Space credential broker", () => {
  it("exchanges assertions in the JSON body and signs blob requests for the author's DID", async () => {
    const { broker, storage, values, fetcher, bootstrap } = harness();
    expect((await bootstrap()).status).toBe(200);
    const exchange = fetcher.mock.calls.find(([url]) => String(url).includes(".getSpaceCredential"));
    expect(exchange?.[0]).toBe("https://space-pds.example/xrpc/com.atproto.space.getSpaceCredential");
    const body = JSON.parse(String(exchange?.[1]?.body));
    expect(body).toEqual({ space, delegationToken, clientAttestation: "app-attestation", credentialKid: expect.stringMatching(/^did:key:zDna/) });
    const exchangeHeaders = new Headers(exchange?.[1]?.headers);
    expect(exchangeHeaders.has("authorization")).toBe(false);
    expect(exchangeHeaders.has("dpop")).toBe(false);
    expect(exchange?.[1]?.redirect).toBe("manual");
    expect(storage.setAlarm).toHaveBeenCalledWith(values.get("credential")!.expiresAt);

    const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
    const response = await broker.fetch(new Request("https://broker/blob", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapping: { mediaId: "photo", space, repo, cid, expectedMime: "image/webp" }, maxBytes: 1024 }),
    }));
    expect(response.status).toBe(200);
    expect(new Uint8Array(await response.arrayBuffer())).toEqual(bytes);
    const blobRequest = fetcher.mock.calls.find(([url]) => String(url).includes(".getBlob?"));
    const headers = new Headers(blobRequest?.[1]?.headers);
    expect(headers.get("atproto-space-audience")).toBe(repo);
    expect(headers.get("authorization")).toBe(`Atproto-Space-Credential ${values.get("credential")!.credential}`);
    expect(headers.has("dpop")).toBe(false);
    expect(blobRequest?.[1]?.redirect).toBe("manual");

    // Verify using only the public did:key that was sent to the authority.
    const encodedKey = base58btc.decode(body.credentialKid.slice("did:key:".length));
    expect([...encodedKey.slice(0, 2)]).toEqual([0x80, 0x24]);
    const raw = ECDH.convertKey(encodedKey.slice(2), "prime256v1", undefined, undefined, "uncompressed") as Buffer;
    const key = createPublicKey({ key: { kty: "EC", crv: "P-256", x: base64url(raw.subarray(1, 33)), y: base64url(raw.subarray(33)) }, format: "jwk" });
    const base = `"authorization": ${headers.get("authorization")}\n"atproto-space-audience": ${repo}\n"@signature-params": ${headers.get("signature-input")!.split("=").slice(1).join("=")}`;
    const signature = Buffer.from(headers.get("signature")!.slice("atproto-space-credential=:".length, -1), "base64");
    expect(verify("sha256", Buffer.from(base), { key, dsaEncoding: "ieee-p1363" }, signature)).toBe(true);
  });

  it.each([
    { exp: 0 }, { exp: "invalid" }, { cnf: { kid: "did:key:wrong" } },
    { sub: "another-space" }, { iss: "did:web:wrong.example" },
    { exp: Math.floor(Date.now() / 1000) + 7200 },
  ])("rejects unusable or incorrectly bound credential claims: %j", async (claims) => {
    const { bootstrap, values } = harness({ claims });
    const response = await bootstrap();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "credential-response-invalid" });
    expect(values.size).toBe(0);
  });

  it("reports deletion and does not store a credential after a refused exchange", async () => {
    const { bootstrap, values } = harness({ exchangeError: "SpaceDeleted" });
    expect(await (await bootstrap()).json()).toEqual({ error: "space-deleted" });
    expect(values.size).toBe(0);
  });

  it("rejects credential-exchange redirects without forwarding the assertions", async () => {
    const { bootstrap, values, fetcher } = harness({ redirectExchange: true });
    const response = await bootstrap();
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "credential-exchange-failed" });
    expect(values.size).toBe(0);
    expect(fetcher).toHaveBeenCalledTimes(2);
    expect(fetcher.mock.calls[1]?.[1]?.redirect).toBe("manual");
  });

  it("rejects blob redirects without forwarding the credential", async () => {
    const { bootstrap, broker, fetcher } = harness({ redirectBlob: true });
    expect((await bootstrap()).status).toBe(200);
    const cid = CID.createV1(0x55, await sha256.digest(bytes)).toString();
    const response = await broker.fetch(new Request("https://broker/blob", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ mapping: { mediaId: "photo", space, repo, cid }, maxBytes: 1024 }),
    }));
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: "blob-fetch-failed" });
    expect(fetcher).toHaveBeenCalledTimes(4);
    expect(fetcher.mock.calls[3]?.[1]?.redirect).toBe("manual");
  });

  it("requires a fresh exchange for stored credentials from the DPoP protocol", async () => {
    const { broker, values, fetcher } = harness();
    values.set("credential", { space, expiresAt: Date.now() + 600_000 } as CredentialState);
    const response = await broker.fetch(new Request("https://broker/blob", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ mapping: { space } }),
    }));
    expect(response.status).toBe(409);
    expect(fetcher).not.toHaveBeenCalled();
    expect(await (await broker.fetch(new Request("https://broker/status"))).json()).toEqual({ ready: false });
  });

  it("discards the private key when the credential expires", async () => {
    const { bootstrap, broker, values } = harness();
    await bootstrap();
    await broker.alarm();
    expect(values.size).toBe(1);
    values.get("credential")!.expiresAt = Date.now() - 1;
    await broker.alarm();
    expect(values.size).toBe(0);
  });
});
