import { verifySha256Cid } from "./cid.js";
import { HttpError, json, readJson } from "./http.js";
import { importPrivateKey } from "./jose.js";
import { parseSpace, resolveService } from "./resolver.js";
import { createSpaceCredentialHeaders, p256DidKey } from "./space-credential.js";
import type { CredentialState, MediaMapping } from "./types.js";

interface BootstrapRequest { space: string; delegationToken: string; clientAttestation?: string }
interface BlobRequest { mapping: MediaMapping; maxBytes: number }

const CREDENTIAL_KEY = "credential";

export class SpaceCredentialBroker implements DurableObject {
  constructor(private readonly state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    try { return await this.route(request); } catch (error) {
      if (error instanceof HttpError) return json({ error: error.code }, error.status);
      console.error("space broker failed", error instanceof Error ? error.message : "unknown error");
      return json({ error: "internal-error" }, 500);
    }
  }

  private async route(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/bootstrap") return this.bootstrap(await readJson<BootstrapRequest>(request));
    if (request.method === "POST" && path === "/blob") return this.fetchBlob(await readJson<BlobRequest>(request));
    if (request.method === "GET" && path === "/status") {
      const credential = await this.state.storage.get<CredentialState>(CREDENTIAL_KEY);
      return json({ ready: credential?.credentialKid !== undefined && credential.expiresAt > Date.now() + 30_000 });
    }
    return json({ error: "not-found" }, 404);
  }

  async alarm(): Promise<void> {
    const credential = await this.state.storage.get<CredentialState>(CREDENTIAL_KEY);
    if (credential !== undefined && credential.expiresAt <= Date.now()) {
      await this.state.storage.delete(CREDENTIAL_KEY);
    }
  }

  private async bootstrap(input: BootstrapRequest): Promise<Response> {
    if (input.delegationToken.length < 20) throw new HttpError(400, "invalid-delegation-token");
    const { authorityDid } = parseSpace(input.space);
    const host = await resolveService(authorityDid, ["#atproto_pds"]);
    const endpoint = `${host}/xrpc/com.atproto.space.getSpaceCredential`;
    const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
    const credentialKid = await p256DidKey(pair.publicKey);
    const privateJwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
    const body = JSON.stringify({
      space: input.space, credentialKid, delegationToken: input.delegationToken,
      ...(input.clientAttestation === undefined ? {} : { clientAttestation: input.clientAttestation }),
    });
    const response = await fetch(endpoint, {
      method: "POST", body, headers: { "content-type": "application/json" }, redirect: "manual",
    });
    if (!response.ok) throw await upstreamError(response, "credential-exchange-failed");
    const result = await response.json() as { credential?: string };
    const credential = result.credential;
    if (typeof credential !== "string") throw new HttpError(502, "credential-response-invalid");
    const expiresAt = credentialExpiry(credential, authorityDid, input.space, credentialKid);
    await this.state.storage.put<CredentialState>(CREDENTIAL_KEY, {
      space: input.space, credential, expiresAt, privateJwk, credentialKid,
    });
    await this.state.storage.setAlarm(expiresAt);
    return json({ ready: true, expiresAt: new Date(expiresAt).toISOString() });
  }

  private async fetchBlob(input: BlobRequest): Promise<Response> {
    const stored = await this.state.storage.get<CredentialState>(CREDENTIAL_KEY);
    if (stored?.credentialKid === undefined || stored.space !== input.mapping.space || stored.expiresAt <= Date.now() + 30_000) {
      throw new HttpError(409, "space-credential-required");
    }
    const repoHost = await resolveService(input.mapping.repo, ["#atproto_pds"]);
    const endpoint = new URL("/xrpc/com.atproto.space.getBlob", repoHost);
    endpoint.searchParams.set("space", input.mapping.space);
    endpoint.searchParams.set("repo", input.mapping.repo);
    endpoint.searchParams.set("cid", input.mapping.cid);
    const key = await importPrivateKey(stored.privateJwk);
    const headers = await createSpaceCredentialHeaders(stored.credential, input.mapping.repo, key);
    const response = await fetch(endpoint.toString(), { headers, redirect: "manual" });
    if (!response.ok) throw await upstreamError(response, "blob-fetch-failed");
    const contentType = (response.headers.get("content-type") ?? "").split(";", 1)[0]!.trim().toLowerCase();
    if (!contentType.startsWith("image/") || contentType === "image/svg+xml") throw new HttpError(502, "unsafe-blob-type");
    if (input.mapping.expectedMime !== undefined && input.mapping.expectedMime.toLowerCase() !== contentType) throw new HttpError(502, "blob-type-mismatch");
    const declaredLength = Number(response.headers.get("content-length"));
    if (Number.isFinite(declaredLength) && declaredLength > input.maxBytes) throw new HttpError(413, "blob-too-large");
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.length > input.maxBytes) throw new HttpError(413, "blob-too-large");
    if (!(await verifySha256Cid(input.mapping.cid, bytes))) throw new HttpError(502, "blob-cid-mismatch");
    return new Response(bytes, { headers: {
      "content-type": contentType,
      "content-length": String(bytes.length),
      "cache-control": "private, no-store",
      "etag": `\"${input.mapping.cid}\"`,
      "x-content-type-options": "nosniff",
    }});
  }
}

async function upstreamError(response: Response, fallback: string): Promise<HttpError> {
  let code = fallback;
  try {
    const body = await response.json() as { error?: string };
    if (body.error === "SpaceDeleted") code = "space-deleted";
  } catch {}
  return new HttpError(response.status === 404 ? 404 : 502, code);
}

// The response comes from the authority's resolved HTTPS service. Repo hosts
// verify the JWT signature; here we check its binding and usable lifetime.
function credentialExpiry(token: string, authorityDid: string, space: string, credentialKid: string): number {
  try {
    const parts = token.split(".");
    if (parts.length !== 3 || !parts[2]) throw new Error("malformed JWT");
    const decode = (value: string) => {
      const normalized = value.replaceAll("-", "+").replaceAll("_", "/");
      return JSON.parse(atob(normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=")));
    };
    const header = decode(parts[0]!);
    const payload = decode(parts[1]!);
    if (header.typ !== "atproto-space-credential+jwt" || payload.iss !== authorityDid ||
        payload.sub !== space || payload.cnf?.kid !== credentialKid || payload.aud !== undefined ||
        !Number.isFinite(payload.iat) || !Number.isFinite(payload.exp) ||
        payload.iat > Date.now() / 1000 + 5 || payload.exp <= payload.iat ||
        payload.exp - payload.iat > 3600 || payload.exp * 1000 <= Date.now() + 30_000) {
      throw new Error("invalid credential claims");
    }
    return payload.exp * 1000;
  } catch { throw new HttpError(502, "credential-response-invalid"); }
}
