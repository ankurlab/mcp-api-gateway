import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Env } from "../src/auth";
import type { RateLimitBinding } from "../src/guard";
import { ORIGIN, call, demoToken, env, rpc, setIp } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

const binding = (allowUntil: number): RateLimitBinding & { keys: string[] } => {
  const keys: string[] = [];
  return { keys, async limit({ key }) { keys.push(key); return { success: keys.length <= allowUntil }; } };
};

describe("kill switch", () => {
  it("turns every dynamic route off but keeps static pages", async () => {
    const off: Env = { ...env, DEMO_DISABLED: "1" };
    for (const p of ["/mcp", "/api/demo/token", "/oauth/register", "/.well-known/oauth-protected-resource"]) {
      expect((await call(p, { method: "POST", body: "{}" }, off)).status).toBe(503);
    }
    expect((await call("/", {}, off)).status).toBe(200);
  });
});

describe("edge rate limits", () => {
  it("uses the Cloudflare binding per IP for every dynamic request", async () => {
    const rl = binding(1);
    const e: Env = { ...env, RL_REQUESTS: rl };
    setIp("203.0.113.7");
    expect((await call("/api/health", {}, e)).status).toBe(200);
    const r = await call("/api/health", {}, e);
    expect(r.status).toBe(429);
    expect(r.headers.get("retry-after")).toBe("60");
    expect(rl.keys).toEqual(["requests:203.0.113.7", "requests:203.0.113.7"]);
  });

  it("limits token minting and client registration separately", async () => {
    const e: Env = { ...env, RL_AUTH: binding(0) };
    expect((await call("/api/demo/token", { method: "POST", headers: { origin: ORIGIN }, body: '{"persona":"alice"}' }, e)).status).toBe(429);
    expect((await call("/oauth/register", { method: "POST", body: "{}" }, e)).status).toBe(429);
    expect((await call("/oauth/token", { method: "POST", body: "" }, e)).status).toBe(429);
  });

  it("caps upstream calls globally before any upstream request is made", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    setIp("203.0.113.8");
    const t = await demoToken("alice");
    const e: Env = { ...env, RL_UPSTREAM: binding(0) };
    const res = await call("/mcp", {
      method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "open_meteo__forecast", arguments: { latitude: 1, longitude: 1 } } }),
    }, e);
    const result = ((await res.json()) as any).result;
    expect(result.content[0].text).toMatch(/^Rate limit exceeded/);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("a failing binding falls back to local limits instead of unlimited", async () => {
    const broken: RateLimitBinding = { limit: async () => { throw new Error("boom"); } };
    setIp("203.0.113.9");
    const e: Env = { ...env, RL_REQUESTS: broken };
    const codes = [];
    for (let i = 0; i < 125; i++) codes.push((await call("/api/health", {}, e)).status);
    expect(codes.filter((c) => c === 429).length).toBeGreaterThan(0);
  });
});

describe("request size and shape", () => {
  let n = 0;
  beforeEach(() => setIp(`192.0.2.${++n}`));
  it("refuses oversized bodies before parsing", async () => {
    const big = "x".repeat(300 * 1024);
    expect((await call("/oauth/register", { method: "POST", body: big })).status).toBe(413);
    expect((await call("/oauth/token", { method: "POST", body: big })).status).toBe(413);
    expect((await call("/api/demo/token", { method: "POST", headers: { origin: ORIGIN }, body: big })).status).toBe(413);
    const t = await demoToken("alice");
    expect((await call("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: big })).status).toBe(413);
  });

  it("odd JSON bodies are client errors, never 500s", async () => {
    for (const body of ["null", "[]", "42", '"x"', "{bad"]) {
      expect((await call("/oauth/token", { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBeLessThan(500);
      expect((await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body })).status).toBe(400);
    }
    const t = await demoToken("alice");
    for (const params of [null, "x", 5, { name: 5 }, { name: "open_meteo__forecast", arguments: [] }]) {
      expect((await rpc(t, "tools/call", params)).status).toBeLessThan(500);
    }
  });

  it("refuses registration for redirect URIs outside known MCP clients", async () => {
    const r = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: ["https://evil.example/cb"] }) });
    expect(r.status).toBe(400);
  });
});

describe("access key", () => {
  beforeEach(() => setIp(`203.0.113.${Math.floor(Math.random() * 250) + 1}`));
  const tokenReq = (body: unknown, e: Env = env) =>
    call("/api/demo/token", { method: "POST", headers: { origin: ORIGIN, "content-type": "application/json" }, body: JSON.stringify(body) }, e);

  it("refuses a playground token without a valid key", async () => {
    for (const body of [{ persona: "alice" }, { persona: "alice", key: "nope-nope-nope" }, { persona: "alice", key: 42 }]) {
      const r = await tokenReq(body);
      expect(r.status).toBe(401);
      const j = (await r.json()) as any;
      expect(j.error).toBe("invalid_access_key");
      expect(j.error_description).toContain("Contact Ankurlabs");
    }
  });

  it("fails closed when no key hashes are configured", async () => {
    const r = await tokenReq({ persona: "alice", key: "test-access-key-0001" }, { ...env, ACCESS_KEY_HASHES: undefined });
    expect(r.status).toBe(401);
  });

  it("revokes issued tokens when the key hash is removed", async () => {
    const t = await demoToken("alice");
    expect((await rpc(t, "tools/list")).status).toBe(200);
    const r = await call("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t}` }, body: '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' }, { ...env, ACCESS_KEY_HASHES: "" });
    expect(r.status).toBe(401);
  });

  it("advertises the requirement in the public catalog", async () => {
    const c = (await (await call("/api/demo/catalog")).json()) as any;
    expect(c.access).toEqual({ key_required: true, contact_url: "https://ankurlabs.com" });
  });
});
