import { afterEach, describe, expect, it, vi } from "vitest";
import { bundle } from "../src/bundle";
import { ORIGIN, call, demoToken, rpc } from "./helpers";

afterEach(() => vi.unstubAllGlobals());

describe("/mcp auth", () => {
  it("401 with resource metadata when the token is missing", async () => {
    const r = await rpc(null, "tools/list");
    expect(r.status).toBe(401);
    expect(r.headers.get("www-authenticate")).toContain(`resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource/mcp"`);
  });

  it("rejects tokens in the query string", async () => {
    const t = await demoToken("alice");
    const r = await call(`/mcp?access_token=${t}`, { method: "POST", headers: { "content-type": "application/json" }, body: "{}" });
    expect(r.status).toBe(401);
  });

  it("rejects garbage tokens and foreign origins", async () => {
    expect((await rpc("a.b.c", "tools/list")).status).toBe(401);
    const t = await demoToken("alice");
    expect((await rpc(t, "tools/list", {}, { origin: "https://evil.example" })).status).toBe(403);
    expect((await rpc(t, "tools/list", {}, { origin: "https://claude.ai" })).headers.get("access-control-allow-origin")).toBe("https://claude.ai");
  });

  it("the web UI token endpoint is same-origin only", async () => {
    const r = await call("/api/demo/token", { method: "POST", headers: { origin: "https://evil.example" }, body: '{"persona":"admin"}' });
    expect(r.status).toBe(403);
  });
});

describe("/mcp protocol", () => {
  it("negotiates handshake versions and refuses the modern envelope so clients fall back", async () => {
    const t = await demoToken("alice");
    const init = (await (await rpc(t, "initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } })).json()) as any;
    expect(init.result.protocolVersion).toBe("2025-06-18");
    const latest = (await (await rpc(t, "initialize", { protocolVersion: "2099-01-01" })).json()) as any;
    expect(latest.result.protocolVersion).toBe("2025-11-25");
    const modern = await rpc(t, "server/discover", { _meta: { "io.modelcontextprotocol/protocolVersion": "2026-07-28" } });
    expect(modern.status).toBe(400);
    expect(((await modern.json()) as any).error).toMatchObject({ code: -32022, data: { supported: expect.arrayContaining(["2025-11-25"]) } });
  });

  it("acknowledges notifications with 202", async () => {
    const t = await demoToken("alice");
    const r = await call("/mcp", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${t}` }, body: JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) });
    expect(r.status).toBe(202);
  });
});

describe("/mcp policy", () => {
  it.each(bundle.personas.map((p) => [p.id, p] as const))("tools/list for %s matches the exported decisions", async (id, p) => {
    const t = await demoToken(id);
    const body = (await (await rpc(t, "tools/list")).json()) as any;
    const expected = Object.entries(p.decisions).filter(([, d]) => d.effect === "allow").map(([n]) => n).sort();
    expect(body.result.tools.map((x: any) => x.name).sort()).toEqual(expected);
    expect(JSON.stringify(body)).not.toContain("x-gateway");
  });

  it("denied and nonexistent tools get the same answer, without a trace, and never reach the upstream", async () => {
    const fetchSpy = vi.fn();
    vi.stubGlobal("fetch", fetchSpy);
    const t = await demoToken("carol");
    const denied = ((await (await rpc(t, "tools/call", { name: "petstore__delete_pet", arguments: { petId: 1 } })).json()) as any).result;
    const unknown = ((await (await rpc(t, "tools/call", { name: "petstore__nope", arguments: {} })).json()) as any).result;
    expect(denied).toEqual({ content: [{ type: "text", text: "Unknown tool: petstore__delete_pet" }], isError: true });
    expect(unknown).toEqual({ content: [{ type: "text", text: "Unknown tool: petstore__nope" }], isError: true });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("allowed calls go through validation and the upstream, with a trace", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ current: { temperature_2m: 21 } }), { headers: { "content-type": "application/json" } })));
    const t = await demoToken("alice");
    const bad = ((await (await rpc(t, "tools/call", { name: "open_meteo__forecast", arguments: { latitude: 999, longitude: 0 } })).json()) as any).result;
    expect(bad.isError).toBe(true);
    expect(bad.content[0].text).toMatch(/^Invalid arguments:/);
    const ok = ((await (await rpc(t, "tools/call", { name: "open_meteo__forecast", arguments: { latitude: 23.8, longitude: 90.4, current: ["temperature_2m"] } })).json()) as any).result;
    expect(ok.isError).toBe(false);
    expect(ok.structuredContent).toEqual({ current: { temperature_2m: 21 } });
    expect(ok._meta["gateway/trace"].map((s: any) => s.step)).toEqual(["auth", "policy", "rate_limit", "schema", "ssrf_guard", "upstream", "shape"]);
  });

  it("rate limits per user", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response("{}", { headers: { "content-type": "application/json" } })));
    const t = await demoToken("bob");
    let last: any;
    for (let i = 0; i < 31; i++) last = ((await (await rpc(t, "tools/call", { name: "petstore__get_inventory", arguments: {} })).json()) as any).result;
    expect(last.content[0].text).toMatch(/^Rate limit exceeded/);
  });
});
