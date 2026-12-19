import { route } from "../src/index";
import type { Env } from "../src/auth";

export const ORIGIN = "https://demo.test";
export const ACCESS_KEY = "test-access-key-0001";
export const ACCESS_KEY_HASH = "1ad84d1218f2777cf26ba257c86697052e1fb6f3dc2e30c698e2f0280c1d6842";
export const env: Env = { ENVIRONMENT: "test", ACCESS_KEY_HASHES: ACCESS_KEY_HASH, ASSETS: { fetch: async () => new Response("asset", { headers: { "content-type": "text/html" } }) } as unknown as Fetcher };

let ip = `198.51.100.${Math.floor(Math.random() * 250) + 1}`;
export const setIp = (v: string) => { ip = v; };

export function call(path: string, init: RequestInit = {}, e: Env = env): Promise<Response> {
  const headers = new Headers(init.headers);
  if (!headers.has("cf-connecting-ip")) headers.set("cf-connecting-ip", ip);
  return route(new Request(ORIGIN + path, { ...init, headers }), e);
}

export async function demoToken(persona: string, key: string | undefined = ACCESS_KEY): Promise<string> {
  const r = await call("/api/demo/token", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify({ persona, key }) });
  return ((await r.json()) as { access_token: string }).access_token;
}

let n = 0;
export async function rpc(token: string | null, method: string, params: unknown = {}, headers: Record<string, string> = {}): Promise<Response> {
  return call("/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream", ...(token ? { authorization: `Bearer ${token}` } : {}), ...headers },
    body: JSON.stringify({ jsonrpc: "2.0", id: ++n, method, params }),
  });
}

export async function pkce(): Promise<{ verifier: string; challenge: string }> {
  const { b64url } = await import("../src/jwt");
  const verifier = b64url(crypto.getRandomValues(new Uint8Array(32)));
  const challenge = b64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier)));
  return { verifier, challenge };
}
