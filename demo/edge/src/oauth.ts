// Minimal, stateless OAuth 2.1 authorization server so real MCP clients (Claude, VS Code, MCP Inspector) can
// connect: RFC 9728 resource metadata, RFC 8414 AS metadata, RFC 7591 dynamic client registration, the
// authorization code flow with mandatory PKCE (S256) and refresh tokens. "Signing in" means picking a persona.
//
// Stateless by design (Workers free plan, no storage): client registrations, codes and refresh tokens are signed
// JWTs with distinct `typ` values. Trade-off: a code is not single-use within its 120 s lifetime; PKCE still
// binds it to the client that started the flow.
import { bundle, personasById } from "./bundle";
import { ACCESS_TTL, REFRESH_TTL, SCOPE, getKeys, mintAccessToken, randomId, resourceUrl, type Env } from "./auth";
import { checkAccessKey, contactUrl, keyIdActive } from "./access";
import { readJsonObject, readText } from "./guard";
import { escapeHtml, html, json } from "./http";
import { sha256b64url, sign, verify, TokenError, type KeySet } from "./jwt";

const CODE_TTL = 120;
const CORS_ANY = { "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "content-type, authorization, mcp-protocol-version", "Access-Control-Allow-Methods": "GET, POST, OPTIONS" };

export function protectedResourceMetadata(origin: string): Response {
  return json({
    resource: resourceUrl(origin), authorization_servers: [origin], scopes_supported: [SCOPE],
    bearer_methods_supported: ["header"], resource_name: `${bundle.title} (live demo)`,
  }, 200, { ...CORS_ANY, "Cache-Control": "public, max-age=300" });
}

export function authServerMetadata(origin: string): Response {
  return json({
    issuer: origin,
    authorization_endpoint: `${origin}/oauth/authorize`,
    token_endpoint: `${origin}/oauth/token`,
    registration_endpoint: `${origin}/oauth/register`,
    scopes_supported: [SCOPE],
    response_types_supported: ["code"],
    grant_types_supported: ["authorization_code", "refresh_token"],
    code_challenge_methods_supported: ["S256"],
    token_endpoint_auth_methods_supported: ["none"],
  }, 200, { ...CORS_ANY, "Cache-Control": "public, max-age=300" });
}

export function corsPreflight(): Response {
  return new Response(null, { status: 204, headers: { ...CORS_ANY, "Access-Control-Max-Age": "600" } });
}

const MAX_FORM = 16 * 1024;
const isLoopback = (u: URL) => u.protocol === "http:" && ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);

/**
 * Only known MCP clients may receive codes, so the consent page can't be used as a phishing hop to an
 * arbitrary site: their https callback hosts, http loopback (native apps, Claude Code, MCP Inspector, RFC 8252)
 * and a few private-use schemes of desktop editors.
 */
export const REDIRECT_HTTPS_HOSTS = ["claude.ai", "claude.com", "vscode.dev", "insiders.vscode.dev", "chatgpt.com", "cursor.com", "www.cursor.com"];
export const REDIRECT_SCHEMES = ["vscode:", "vscode-insiders:", "cursor:", "windsurf:"];

export function validRedirectUri(raw: unknown): raw is string {
  if (typeof raw !== "string" || raw.length > 512) return false;
  let u: URL;
  try { u = new URL(raw); } catch { return false; }
  if (u.hash || u.username || u.password) return false;
  if (u.protocol === "https:") return REDIRECT_HTTPS_HOSTS.includes(u.hostname) && (u.port === "" || u.port === "443");
  if (isLoopback(u)) return true;
  return REDIRECT_SCHEMES.includes(u.protocol);
}

/** Exact match, except loopback redirect URIs may use any port (RFC 8252 section 7.3). */
export function redirectMatches(registered: string[], candidate: string): boolean {
  if (registered.includes(candidate)) return true;
  let c: URL;
  try { c = new URL(candidate); } catch { return false; }
  if (!isLoopback(c)) return false;
  return registered.some((r) => {
    const u = new URL(r);
    return isLoopback(u) && u.hostname === c.hostname && u.pathname === c.pathname && u.search === c.search;
  });
}

function oauthError(error: string, description: string, status = 400): Response {
  return json({ error, error_description: description }, status, CORS_ANY);
}

export async function register(req: Request, env: Env, origin: string): Promise<Response> {
  const body = await readJsonObject(req, MAX_FORM);
  if (!body) return oauthError("invalid_client_metadata", "body must be a JSON object");
  const uris = body.redirect_uris;
  if (!Array.isArray(uris) || uris.length === 0 || uris.length > 5 || !uris.every(validRedirectUri)) {
    return oauthError("invalid_redirect_uri", `1-5 redirect_uris required: http loopback, ${REDIRECT_SCHEMES.join(" ")} or https on ${REDIRECT_HTTPS_HOSTS.join(", ")}`);
  }
  const name = typeof body.client_name === "string" ? body.client_name.slice(0, 64) : "MCP client";
  const keys = await getKeys(env);
  const iat = Math.floor(Date.now() / 1000);
  const clientId = await sign(keys, "client+jwt", { iss: origin, redirect_uris: uris, client_name: name, iat });
  return json({
    client_id: clientId, client_id_issued_at: iat, client_name: name, redirect_uris: uris,
    token_endpoint_auth_method: "none", grant_types: ["authorization_code", "refresh_token"], response_types: ["code"], scope: SCOPE,
  }, 201, CORS_ANY);
}

interface AuthzRequest { clientId: string; clientName: string; redirectUri: string; state: string; challenge: string; scope: string }

async function parseAuthz(p: URLSearchParams, keys: KeySet, origin: string): Promise<AuthzRequest | { fatal: string } | { redirectError: string; redirectUri: string; state: string }> {
  const clientId = p.get("client_id") ?? "";
  let client: Record<string, unknown>;
  try { client = await verify(keys, clientId, "client+jwt", { iss: origin }); } catch { return { fatal: "Unknown client_id. Register the client again (dynamic client registration)." }; }
  const redirectUri = p.get("redirect_uri") ?? "";
  // Re-checked on every use, so tightening the allow-list also applies to clients registered earlier.
  const registered = (Array.isArray(client.redirect_uris) ? client.redirect_uris : []).filter(validRedirectUri);
  if (!redirectUri && registered.length !== 1) return { fatal: "redirect_uri is required." };
  const target = redirectUri || registered[0]!;
  if (!redirectMatches(registered, target)) return { fatal: "redirect_uri does not match the registered client." };
  const state = p.get("state") ?? "";
  const err = (e: string) => ({ redirectError: e, redirectUri: target, state });
  if (p.get("response_type") !== "code") return err("unsupported_response_type");
  const challenge = p.get("code_challenge") ?? "";
  if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) return err("invalid_request");
  const resource = p.get("resource");
  if (resource && resource.replace(/\/$/, "") !== resourceUrl(origin)) return err("invalid_target");
  return { clientId, clientName: String(client.client_name ?? "MCP client"), redirectUri: target, state, challenge, scope: SCOPE };
}

function redirectWith(uri: string, params: Record<string, string>): Response {
  const u = new URL(uri);
  for (const [k, v] of Object.entries(params)) if (v) u.searchParams.set(k, v);
  return new Response(null, { status: 302, headers: { Location: u.toString(), "Cache-Control": "no-store" } });
}

function page(title: string, body: string, status = 200): Response {
  return html(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>${escapeHtml(title)}</title><link rel="icon" href="/favicon.svg"><link rel="stylesheet" href="/app.css"></head>
<body class="consent-body"><main class="consent">${body}</main></body></html>`, status);
}

export async function authorize(req: Request, env: Env, origin: string): Promise<Response> {
  const keys = await getKeys(env);
  const params = req.method === "POST" ? new URLSearchParams(await readText(req, MAX_FORM)) : new URL(req.url).searchParams;
  const a = await parseAuthz(params, keys, origin);
  if ("fatal" in a) return page("Authorization error", `<h1>Can't continue</h1><p class="muted">${escapeHtml(a.fatal)}</p><p><a class="btn" href="/">Back to the demo</a></p>`, 400);
  if ("redirectError" in a) return redirectWith(a.redirectUri, { error: a.redirectError, state: a.state, iss: origin });

  if (req.method === "POST") {
    const persona = personasById.get(params.get("persona") ?? "");
    if (params.get("decision") === "deny") return redirectWith(a.redirectUri, { error: "access_denied", state: a.state, iss: origin });
    if (!persona) return page("Pick a persona", "<p>Unknown persona.</p>", 400);
    const akid = await checkAccessKey(env, params.get("access_key"));
    if (!akid) return consentPage(env, a, params, "That access key isn't valid. Contact Ankurlabs for one.", 401);
    const now = Math.floor(Date.now() / 1000);
    const code = await sign(keys, "code+jwt", {
      iss: origin, client: await sha256b64url(a.clientId), redirect_uri: a.redirectUri, challenge: a.challenge,
      persona: persona.id, akid, iat: now, exp: now + CODE_TTL, jti: randomId(),
    });
    return redirectWith(a.redirectUri, { code, state: a.state, iss: origin });
  }
  return consentPage(env, a, params);
}

function consentPage(env: Env, a: AuthzRequest, params: URLSearchParams, error = "", status = 200): Response {
  const host = (() => { try { const u = new URL(a.redirectUri); return u.protocol.startsWith("http") ? u.host : u.protocol; } catch { return "?"; } })();
  const hidden = ["client_id", "redirect_uri", "state", "code_challenge", "code_challenge_method", "response_type", "resource", "scope"]
    .filter((k) => params.has(k)).map((k) => `<input type="hidden" name="${k}" value="${escapeHtml(params.get(k)!)}">`).join("");
  const cards = bundle.personas.map((p) => {
    const allowed = Object.values(p.decisions).filter((d) => d.effect === "allow").length;
    return `<button class="persona-pick" type="submit" name="persona" value="${escapeHtml(p.id)}">
      <span class="avatar" data-persona="${escapeHtml(p.id)}">${escapeHtml(p.name[0]!)}</span>
      <span class="pp-text"><strong>${escapeHtml(p.name)}</strong> <span class="muted">${escapeHtml(p.title)}</span>
      <span class="pp-roles">${p.roles.length ? p.roles.map((r) => `<code>${escapeHtml(r)}</code>`).join(" ") : '<span class="muted">no roles</span>'}</span></span>
      <span class="pp-count">${allowed}<small>tools</small></span></button>`;
  }).join("");
  return page("Sign in to the MCP Gateway demo", `
    <div class="consent-brand"><span class="logo-mark"></span> MCP Gateway <span class="pill">live demo</span></div>
    <h1>Connect <em>${escapeHtml(a.clientName)}</em></h1>
    <p class="muted">Choose who to sign in as. In production this is your Entra ID login, and your app roles decide which tools you see.
    The client will get a 1-hour demo token and be sent back to <code>${escapeHtml(host)}</code>.</p>
    <form method="post" action="/oauth/authorize" class="persona-picks">${hidden}
      <label class="access-field"><span>Access key</span>
        <input type="password" name="access_key" required minlength="8" maxlength="200" autocomplete="off" placeholder="ankur-…" aria-describedby="key-help"${error ? ' aria-invalid="true"' : ""}>
      </label>
      ${error ? `<p class="form-error" role="alert">${escapeHtml(error)}</p>` : ""}
      <p id="key-help" class="muted small">The live demo is invite-only. No key? <a href="${escapeHtml(contactUrl(env))}" target="_blank" rel="noopener">Contact Ankurlabs</a>.</p>
      ${cards}
      <button class="btn ghost" type="submit" name="decision" value="deny" formnovalidate>Cancel</button></form>`, status);
}

export async function token(req: Request, env: Env, origin: string): Promise<Response> {
  const keys = await getKeys(env);
  const ct = req.headers.get("content-type") ?? "";
  const p = ct.includes("application/json")
    ? new URLSearchParams(Object.entries(((await readJsonObject(req, MAX_FORM)) ?? {}) as Record<string, string>).filter(([, v]) => typeof v === "string"))
    : new URLSearchParams(await readText(req, MAX_FORM));
  const grant = p.get("grant_type");
  const clientId = p.get("client_id") ?? "";
  try { await verify(keys, clientId, "client+jwt", { iss: origin }); } catch { return oauthError("invalid_client", "unknown client_id", 401); }
  const clientHash = await sha256b64url(clientId);
  let personaId: string;
  let akid: unknown;
  try {
    if (grant === "authorization_code") {
      const code = await verify(keys, p.get("code") ?? "", "code+jwt", { iss: origin });
      if (code.client !== clientHash) return oauthError("invalid_grant", "code was issued to another client");
      if (p.has("redirect_uri") && code.redirect_uri !== p.get("redirect_uri")) return oauthError("invalid_grant", "redirect_uri mismatch");
      const verifier = p.get("code_verifier") ?? "";
      if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || (await sha256b64url(verifier)) !== code.challenge) return oauthError("invalid_grant", "PKCE verification failed");
      personaId = String(code.persona);
      akid = code.akid;
    } else if (grant === "refresh_token") {
      const rt = await verify(keys, p.get("refresh_token") ?? "", "rt+jwt", { iss: origin });
      if (rt.client !== clientHash) return oauthError("invalid_grant", "refresh token was issued to another client");
      personaId = String(rt.persona);
      akid = rt.akid;
    } else {
      return oauthError("unsupported_grant_type", "use authorization_code or refresh_token");
    }
  } catch (e) {
    if (e instanceof TokenError) return oauthError("invalid_grant", e.message);
    throw e;
  }
  const persona = personasById.get(personaId);
  if (!persona) return oauthError("invalid_grant", "unknown persona");
  if (typeof akid !== "string" || !keyIdActive(env, akid)) return oauthError("invalid_grant", "access key revoked; contact Ankurlabs for a new one");
  const access = await mintAccessToken(keys, origin, persona, akid, { clientId: clientHash.slice(0, 16), sub: `demo-${persona.id}-${clientHash.slice(0, 10)}` });
  const now = Math.floor(Date.now() / 1000);
  const refresh = await sign(keys, "rt+jwt", { iss: origin, client: clientHash, persona: persona.id, akid, iat: now, exp: now + REFRESH_TTL, jti: randomId() });
  return json({ access_token: access.token, token_type: "Bearer", expires_in: ACCESS_TTL, refresh_token: refresh, scope: SCOPE }, 200, { ...CORS_ANY, Pragma: "no-cache" });
}
