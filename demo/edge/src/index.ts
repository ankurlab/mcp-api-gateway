// Edge demo entry point. Static UI from public/ (Workers static assets); dynamic routes below.
import { bundle, personasById } from "./bundle";
import { ConfigMissing, getKeys, mintAccessToken, ACCESS_TTL, type Env } from "./auth";
import { json, SECURITY_HEADERS, withHeaders, PAGE_CSP } from "./http";
import { handleMcp, preflight } from "./mcp";
import { authServerMetadata, authorize, corsPreflight, protectedResourceMetadata, register, token } from "./oauth";
import { BodyTooLarge, allow, disabled, readJsonObject } from "./guard";
import { checkAccessKey, contactUrl } from "./access";

function catalog(env: Env): unknown {
  return {
    title: bundle.title,
    apis: Object.fromEntries(Object.entries(bundle.apis).map(([id, a]) => [id, {
      display_name: a.display_name, description: a.description, host: new URL(a.base_url).host, upstream_auth: a.upstream_auth,
    }])),
    tools: bundle.tools.map((t) => ({
      name: t.name, title: t.title, description: t.description, inputSchema: t.inputSchema, annotations: t.annotations,
      api: t["x-gateway"].api, method: t["x-gateway"].method, path: t["x-gateway"].path,
    })),
    personas: bundle.personas,
    policy: bundle.policy,
    limits: bundle.gateway.limits,
    rate_limits: bundle.gateway.rate_limits,
    access: { key_required: true, contact_url: contactUrl(env) },
  };
}

async function demoToken(req: Request, env: Env, origin: string, ip: string): Promise<Response> {
  // Used by the web UI only: same-origin, small JSON body, per-IP limit.
  if (req.headers.get("origin") !== origin) return json({ error: "cross-origin requests are not allowed" }, 403);
  if (!(await allow(env, "auth", ip))) return tooMany();
  const body = await readJsonObject(req, 1024);
  const akid = await checkAccessKey(env, body?.key);
  if (!akid) return json({ error: "invalid_access_key", error_description: "A valid access key is required. Contact Ankurlabs for one.", contact: contactUrl(env) }, 401);
  const persona = personasById.get(String(body?.persona ?? ""));
  if (!persona) return json({ error: "unknown persona" }, 400);
  const t = await mintAccessToken(await getKeys(env), origin, persona, akid);
  return json({ access_token: t.token, token_type: "Bearer", expires_in: ACCESS_TTL, sub: t.sub, persona: persona.id });
}


export const tooMany = () => json({ error: "rate_limited", error_description: "Too many requests. Try again in a minute." }, 429, { "Retry-After": "60" });

const isDynamic = (p: string) => p === "/mcp" || p === "/mcp/" || p.startsWith("/.well-known/") || p.startsWith("/oauth/") || p.startsWith("/api/");

/** Dispatch plus the expected error mapping (size cap, missing key). Anything else becomes a 500 in fetch(). */
export async function route(req: Request, env: Env): Promise<Response> {
  try {
    return await dispatch(req, env);
  } catch (e) {
    if (e instanceof ConfigMissing) return json({ error: "server_misconfigured", error_description: e.message }, 503);
    if (e instanceof BodyTooLarge) return json({ error: "request_too_large" }, 413);
    throw e;
  }
}

async function dispatch(req: Request, env: Env): Promise<Response> {
  const url = new URL(req.url);
  const origin = url.origin;
  const ip = req.headers.get("cf-connecting-ip") ?? "unknown";
  const p = url.pathname;

  if (isDynamic(p)) {
    if (disabled(env)) return json({ error: "demo_disabled", error_description: "The demo is switched off for now." }, 503, { "Retry-After": "3600" });
    if (req.method !== "OPTIONS" && !(await allow(env, "requests", ip))) return tooMany();
  }

  if (p === "/mcp" || p === "/mcp/") return handleMcp(req, env, origin, ip);
  if (p.startsWith("/.well-known/")) {
    if (req.method === "OPTIONS") return corsPreflight();
    if (p === "/.well-known/oauth-protected-resource" || p === "/.well-known/oauth-protected-resource/mcp") return protectedResourceMetadata(origin);
    if (p === "/.well-known/oauth-authorization-server" || p === "/.well-known/oauth-authorization-server/mcp" || p === "/.well-known/openid-configuration") return authServerMetadata(origin);
    if (p === "/.well-known/jwks.json") return json({ keys: [(await getKeys(env)).publicJwk] }, 200, { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=300" });
    return json({ error: "not found" }, 404);
  }
  if (p.startsWith("/oauth/")) {
    if (req.method === "OPTIONS") return corsPreflight();
    if ((p === "/oauth/register" || p === "/oauth/token" || p === "/oauth/authorize") && req.method === "POST" && !(await allow(env, "auth", ip))) return tooMany();
    if (p === "/oauth/register" && req.method === "POST") return register(req, env, origin);
    if (p === "/oauth/authorize" && (req.method === "GET" || req.method === "POST")) return authorize(req, env, origin);
    if (p === "/oauth/token" && req.method === "POST") return token(req, env, origin);
    return json({ error: "not found" }, 404);
  }
  if (p === "/api/demo/catalog" && req.method === "GET") return json(catalog(env), 200, { "Cache-Control": "public, max-age=60" });
  if (p === "/api/demo/token" && req.method === "POST") return demoToken(req, env, origin, ip);
  if (p === "/api/health") return json({ status: "ok", tools: bundle.tools.length, apis: Object.keys(bundle.apis).length });
  if (p.startsWith("/api/")) return json({ error: "not found" }, 404);

  // Static assets (only reached when public/ has no match, or for HTML we want to harden).
  const res = await env.ASSETS.fetch(req);
  const headers: Record<string, string> = { ...SECURITY_HEADERS };
  if ((res.headers.get("content-type") ?? "").includes("text/html")) headers["Content-Security-Policy"] = PAGE_CSP;
  return withHeaders(res, headers);
}

export default {
  async fetch(req: Request, env: Env): Promise<Response> {
    try {
      return await route(req, env);
    } catch (e) {
      console.error(JSON.stringify({ event: "unhandled_error", error: String(e) }));
      return json({ error: "internal_error" }, 500);
    }
  },
} satisfies ExportedHandler<Env>;
