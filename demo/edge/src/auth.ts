// Demo token issuer + bearer verification for /mcp.
// Production uses Entra ID (see the Python gateway). This demo issues its own short-lived ES256 tokens for fixed
// personas, because public visitors have no accounts. The checks on /mcp are the same: signature, alg, issuer,
// audience, expiry, scope, Authorization header only.
import { personasById, type Persona } from "./bundle";
import { generateKeySet, importKeySet, sign, verify, TokenError, b64url, type KeySet } from "./jwt";
import type { GuardEnv } from "./guard";
import { keyIdActive } from "./access";

export interface Env extends GuardEnv {
  ASSETS: Fetcher;
  SIGNING_JWK?: string;
  /** Comma-separated SHA-256 hex digests of the demo access keys (secret). See access.ts. */
  ACCESS_KEY_HASHES?: string;
  /** Where people can ask for a key (shown in the UI and on the consent page). */
  CONTACT_URL?: string;
  ENVIRONMENT?: string;
}

export const SCOPE = "mcp.access";
export const ACCESS_TTL = 3600;
export const REFRESH_TTL = 7 * 24 * 3600;

let cached: { source: string; keys: Promise<KeySet> } | null = null;

export class ConfigMissing extends Error {}

export function getKeys(env: Env): Promise<KeySet> {
  const source = env.SIGNING_JWK ?? "";
  if (cached?.source === source) return cached.keys;
  let keys: Promise<KeySet>;
  if (source) keys = importKeySet(JSON.parse(source));
  else if (env.ENVIRONMENT === "local" || env.ENVIRONMENT === "test") keys = generateKeySet(); // per-isolate, dev only
  else return Promise.reject(new ConfigMissing("SIGNING_JWK secret is not configured"));
  cached = { source, keys };
  return keys;
}

export const resourceUrl = (origin: string) => `${origin}/mcp`;

export function randomId(bytes = 12): string {
  return b64url(crypto.getRandomValues(new Uint8Array(bytes)));
}

export async function mintAccessToken(
  keys: KeySet, origin: string, persona: Persona, akid: string, opts: { sub?: string; clientId?: string } = {},
): Promise<{ token: string; sub: string; exp: number }> {
  const now = Math.floor(Date.now() / 1000);
  const sub = opts.sub ?? `demo-${persona.id}-${randomId(6)}`;
  const exp = now + ACCESS_TTL;
  const token = await sign(keys, "at+jwt", {
    iss: origin, aud: resourceUrl(origin), sub, persona: persona.id, roles: persona.roles, name: persona.name,
    scope: SCOPE, akid, iat: now, nbf: now, exp, jti: randomId(), ...(opts.clientId ? { client_id: opts.clientId } : {}),
  });
  return { token, sub, exp };
}

export interface AuthedCaller { sub: string; persona: Persona; clientId?: string }

export class AuthError extends Error {
  constructor(message: string, readonly status: 401 | 403, readonly code: "invalid_token" | "insufficient_scope" | "invalid_request") {
    super(message);
  }
}

export async function authenticate(req: Request, env: Env, origin: string): Promise<AuthedCaller> {
  const url = new URL(req.url);
  if (url.searchParams.has("access_token")) throw new AuthError("tokens are only accepted in the Authorization header", 401, "invalid_request");
  const header = req.headers.get("authorization") ?? "";
  const m = /^Bearer ([A-Za-z0-9._-]+)$/.exec(header);
  if (!m) throw new AuthError("missing bearer token", 401, "invalid_request");
  const keys = await getKeys(env);
  let claims: Record<string, unknown>;
  try {
    claims = await verify(keys, m[1]!, "at+jwt", { iss: origin, aud: resourceUrl(origin) });
  } catch (e) {
    if (e instanceof TokenError) throw new AuthError(e.message, 401, "invalid_token");
    throw e;
  }
  const scopes = typeof claims.scope === "string" ? claims.scope.split(" ") : [];
  if (!scopes.includes(SCOPE)) throw new AuthError(`token lacks scope ${SCOPE}`, 403, "insufficient_scope");
  if (!keyIdActive(env, claims.akid)) throw new AuthError("access key revoked or missing", 401, "invalid_token");
  const persona = personasById.get(String(claims.persona));
  if (!persona || typeof claims.sub !== "string") throw new AuthError("unknown persona", 401, "invalid_token");
  return { sub: claims.sub, persona, clientId: typeof claims.client_id === "string" ? claims.client_id : undefined };
}

export function wwwAuthenticate(origin: string, err?: AuthError): string {
  const parts = [`Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`, `scope="${SCOPE}"`];
  if (err && err.code !== "invalid_request") parts.push(`error="${err.code}"`, `error_description="${err.message.replace(/"/g, "'")}"`);
  return parts.join(", ");
}
