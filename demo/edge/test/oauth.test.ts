import { describe, expect, it } from "vitest";
import { redirectMatches, validRedirectUri } from "../src/oauth";
import { ACCESS_KEY, ORIGIN, call, env, pkce, rpc } from "./helpers";

const form = (o: Record<string, string>) => ({ method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams(o).toString() });

async function registerClient(redirect = "https://claude.ai/api/mcp/auth_callback"): Promise<string> {
  const r = await call("/oauth/register", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ redirect_uris: [redirect], client_name: "Test" }) });
  expect(r.status).toBe(201);
  return ((await r.json()) as any).client_id;
}

async function getCode(clientId: string, challenge: string, persona = "alice", redirect = "https://claude.ai/api/mcp/auth_callback"): Promise<string> {
  const params = { response_type: "code", client_id: clientId, redirect_uri: redirect, code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: `${ORIGIN}/mcp` };
  const page = await call(`/oauth/authorize?${new URLSearchParams(params)}`);
  expect(page.status).toBe(200);
  expect(await page.text()).toContain('name="persona" value="alice"');
  const r = await call("/oauth/authorize", form({ ...params, persona, access_key: ACCESS_KEY }));
  expect(r.status).toBe(302);
  const loc = new URL(r.headers.get("location")!);
  expect(loc.origin + loc.pathname).toBe(redirect);
  expect(loc.searchParams.get("state")).toBe("s1");
  return loc.searchParams.get("code")!;
}

const authzParams = (clientId: string, challenge: string) => ({ response_type: "code", client_id: clientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_challenge: challenge, code_challenge_method: "S256", state: "s1", resource: `${ORIGIN}/mcp` });

describe("oauth access key", () => {
  it("shows the key field and a contact link on the consent page", async () => {
    const { challenge } = await pkce();
    const html = await (await call(`/oauth/authorize?${new URLSearchParams(authzParams(await registerClient(), challenge))}`)).text();
    expect(html).toContain('name="access_key"');
    expect(html).toContain("Contact Ankurlabs");
  });

  it("re-renders the consent page instead of issuing a code without a valid key", async () => {
    const { challenge } = await pkce();
    const params = authzParams(await registerClient(), challenge);
    for (const access_key of ["", "wrong-key-123", ACCESS_KEY + "x"]) {
      const r = await call("/oauth/authorize", form({ ...params, persona: "alice", access_key }));
      expect(r.status).toBe(401);
      expect(r.headers.get("location")).toBeNull();
      expect(await r.text()).toContain("access key isn");
    }
  });

  it("revokes codes, refresh and access tokens when the key hash is removed", async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();
    const code = await getCode(clientId, challenge);
    const t = (await (await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId }))).json()) as any;
    const revoked = { ...env, ACCESS_KEY_HASHES: "0".repeat(64) };
    const ref = await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId }), revoked);
    expect(((await ref.json()) as any).error).toBe("invalid_grant");
    const mcp = await call("/mcp", { method: "POST", headers: { "content-type": "application/json", accept: "application/json, text/event-stream", authorization: `Bearer ${t.access_token}` }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) }, revoked);
    expect(mcp.status).toBe(401);
  });
});

describe("oauth", () => {
  it("publishes metadata", async () => {
    const prm = (await (await call("/.well-known/oauth-protected-resource/mcp")).json()) as any;
    expect(prm.resource).toBe(`${ORIGIN}/mcp`);
    const as = (await (await call("/.well-known/oauth-authorization-server")).json()) as any;
    expect(as.code_challenge_methods_supported).toEqual(["S256"]);
  });

  it("runs the full code + PKCE flow, then refresh", async () => {
    const clientId = await registerClient();
    const { verifier, challenge } = await pkce();
    const code = await getCode(clientId, challenge);
    const tok = await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: verifier, client_id: clientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback" }));
    expect(tok.status).toBe(200);
    const t = (await tok.json()) as any;
    const list = (await (await rpc(t.access_token, "tools/list")).json()) as any;
    expect(list.result.tools.length).toBe(4);
    const ref = await call("/oauth/token", form({ grant_type: "refresh_token", refresh_token: t.refresh_token, client_id: clientId }));
    expect(ref.status).toBe(200);
    // a code or refresh token is never accepted as an access token
    expect((await rpc(code, "tools/list")).status).toBe(401);
    expect((await rpc(t.refresh_token, "tools/list")).status).toBe(401);
  });

  it("rejects a wrong verifier and a code from another client", async () => {
    const [c1, c2] = [await registerClient(), await registerClient()];
    const { challenge } = await pkce();
    const code = await getCode(c1, challenge);
    const wrong = await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: c1 }));
    expect(((await wrong.json()) as any).error).toBe("invalid_grant");
    const other = await call("/oauth/token", form({ grant_type: "authorization_code", code, code_verifier: "x".repeat(43), client_id: c2 }));
    expect(((await other.json()) as any).error_description).toContain("another client");
  });

  it("refuses unregistered redirect URIs and missing PKCE", async () => {
    const clientId = await registerClient();
    const bad = await call(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://evil.example/cb", code_challenge: "a".repeat(43), code_challenge_method: "S256" })}`);
    expect(bad.status).toBe(400);
    const noPkce = await call(`/oauth/authorize?${new URLSearchParams({ response_type: "code", client_id: clientId, redirect_uri: "https://claude.ai/api/mcp/auth_callback" })}`);
    expect(new URL(noPkce.headers.get("location")!).searchParams.get("error")).toBe("invalid_request");
  });

  it("validates redirect URIs", () => {
    expect(validRedirectUri("https://claude.ai/api/mcp/auth_callback")).toBe(true);
    expect(validRedirectUri("http://127.0.0.1:33418/")).toBe(true);
    expect(validRedirectUri("vscode://ms-vscode/callback")).toBe(true);
    expect(validRedirectUri("http://evil.example/cb")).toBe(false);
    expect(validRedirectUri("https://evil.example/cb")).toBe(false); // not a known MCP client
    expect(validRedirectUri("https://claude.ai.evil.example/cb")).toBe(false);
    expect(validRedirectUri("https://claude.ai:8443/cb")).toBe(false);
    expect(validRedirectUri("https://user@claude.ai/cb")).toBe(false);
    expect(validRedirectUri("https://vscode.dev/redirect")).toBe(true);
    expect(validRedirectUri("myapp://cb")).toBe(false);
    expect(validRedirectUri("javascript:alert(1)")).toBe(false);
    expect(redirectMatches(["http://127.0.0.1:1000/cb"], "http://127.0.0.1:5555/cb")).toBe(true);
    expect(redirectMatches(["http://127.0.0.1:1000/cb"], "http://127.0.0.1:5555/other")).toBe(false);
  });
});
