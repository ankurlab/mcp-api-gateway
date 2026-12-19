# Edge demo (Cloudflare Workers)

A public, free-to-host demo of the MCP Gateway at **https://mcp.demo.ankurlabs.com**: a playground UI plus a
real remote MCP endpoint (`/mcp`) that Claude, VS Code, Claude Code or MCP Inspector can connect to.

The Python gateway can't run on the Workers free plan (10 ms CPU per request, no containers), so this is a
small TypeScript edge port. **The Python code stays the source of truth.** `mcp-gateway export-demo` loads the
real config, generates tools with the real OpenAPI generator, and evaluates the real policy engine for every
persona × tool. The output is `src/bundle.json`. The Worker only looks decisions up; it never re-implements
policy semantics. CI fails if the bundle is out of date (`export-demo --check`, `tests/unit/test_demo_export.py`).

```
config/ + demo/personas.yaml ──(mcp-gateway export-demo)──▶ demo/edge/src/bundle.json ──▶ Worker
```

## What the Worker does

| Path | Purpose |
|---|---|
| `/` | Playground UI (`public/`, static assets, no third-party code) |
| `POST /mcp` | Stateless Streamable HTTP MCP: `initialize`, `ping`, `tools/list`, `tools/call` (JSON responses) |
| `/.well-known/oauth-protected-resource[/mcp]` | RFC 9728 resource metadata |
| `/.well-known/oauth-authorization-server` | RFC 8414 AS metadata |
| `/oauth/register`, `/oauth/authorize`, `/oauth/token` | DCR, persona picker (consent page), code + PKCE (S256) and refresh grants |
| `POST /api/demo/token` | Same-origin only: a 1-hour token for the playground |
| `GET /api/demo/catalog` | Tools, personas, decisions and rules for the UI |

`tools/call` runs the same pipeline as `ToolPipeline` in Python: policy lookup → rate limit → JSON Schema
validation → upstream request (fixed base URL, encoded path params, https only, host allow-list re-checked on
every redirect, size cap, timeout) → response shaping (`max_tool_output_chars`) → one audit line in Workers
Logs. Allowed calls return a `_meta["gateway/trace"]` that the playground draws. Denied and unknown tools get
the same `Unknown tool: <name>` and no trace.

## Access keys

The demo is invite-only. Anyone can browse the page and the public catalog, but no token is issued without an
access key from Ankurlabs ("Contact Ankurlabs" links point at `CONTACT_URL`, default `https://ankurlabs.com`).

- The secret `ACCESS_KEY_HASHES` holds comma-separated SHA-256 hex digests of the keys, never the keys. With no
  hashes configured, no token is issued (fail closed).
- The key is checked where tokens are born: `/api/demo/token` (the playground sends it from `sessionStorage`)
  and the OAuth consent page (a password field above the personas; a wrong key re-renders the page with 401 and
  issues no code).
- Every code, refresh and access token carries `akid` (first 16 hex chars of the key hash). The token endpoint
  and `/mcp` re-check that the key id is still configured, so removing a hash revokes everything issued with it
  at once.

```bash
npm run new-access-key            # prints key + hash; give the key to the person
# add the hash (comma-separated with the existing ones) and upload:
printf '%s' "<hash1>,<hash2>" | npx wrangler secret put ACCESS_KEY_HASHES
```

`wrangler secret put` replaces the whole value, so keep a private list of the hashes and who holds each key.
For `wrangler dev`, `.dev.vars` (gitignored) holds the hash of `local-dev-key-0001`.

## Differences from the production gateway (on purpose)

- **Identity:** fixed demo personas (`demo/personas.yaml`) instead of Entra ID. Tokens are ES256 JWTs signed by
  the Worker (secret `SIGNING_JWK`), 1 hour, audience `<origin>/mcp`, scope `mcp.access`. Codes, refresh tokens
  and client registrations are also signed JWTs with distinct `typ` values, so the Worker needs no storage. A
  code is therefore not single-use within its 120 s lifetime; PKCE still binds it to the client that started the flow.
- **Policy:** precomputed per persona, not evaluated per request.
- **Rate limits:** in-memory per isolate (best effort), plus a per-IP bucket, because demo tokens are free to mint.
- **Secrets:** none. Only APIs that work without credentials are exported. The exporter refuses any other API
  unless it is listed in `drop_upstream_auth` (Petstore's public sandbox ignores its key).
- **Private networks:** no DNS/IP check, because Workers can only reach the public internet.
- **Protocol:** handshake-era versions (2024-11-05 to 2025-11-25). Requests in the 2026-07-28 envelope get
  `-32022` with the supported list, so modern clients fall back to `initialize`.
- **Path parameters:** `.` and `..` are rejected. WHATWG URL parsing (used by `fetch`) normalises `%2E%2E`
  as a dot segment, unlike httpx. The executor also checks the built path has as many segments as the template.

## Guard rails (cost and abuse)

| Threat | Guard | Verified |
|---|---|---|
| Request floods / denial of wallet | Per-IP limits on every dynamic route (`RL_REQUESTS` 120/min), token minting + DCR + token endpoint (`RL_AUTH` 20/min), tool calls (`RL_TOOLS` 30/min), plus a local bucket per isolate. Static pages are free and unlimited | Unit tests; live: sustained load was cut from ~59 to ~6 accepted req/s after the first ~10 s. The binding is approximate: short bursts of a few hundred pass |
| Using the demo to hammer the public APIs | Global upstream budget (`RL_UPSTREAM` 600/min per location), checked before any upstream request; per-user/tool buckets as in the Python gateway; 1 MiB response cap; per-API timeouts | Unit test (no `fetch` once the budget is spent) |
| CPU cost | `[limits] cpu_ms = 50` (enforced on Workers Paid; the Free plan's own cap is 10 ms) | Deployed |
| Phishing via the consent page | Redirect URIs limited to known MCP clients (claude.ai, claude.com, vscode.dev, chatgpt.com, cursor.com), http loopback and editor schemes; re-checked on every authorization, so older registrations are covered too | Unit tests; live: `https://evil.example` registration refused |
| Large or odd bodies | Bodies read with a hard cap (16 KiB for OAuth/token routes, 256 KiB for `/mcp`), refused before parsing; non-object JSON is a 4xx, never a 500 | Unit tests; live 413 and 401 |
| Token forgery or confusion | ES256 only, `kid`, issuer, audience, expiry and scope checked; codes, refresh tokens and registrations have their own `typ` and are never accepted as access tokens | Unit tests |
| SSRF and path tricks | Fixed base URLs, host allow-list re-checked on every redirect, https only, `.`/`..` refused, segment count checked | Unit tests |
| XSS / clickjacking | Strict CSP (`script-src 'self'`, no inline code), DOM built with `textContent` only, all server HTML escaped, `frame-ancestors 'none'` | Code review |
| Strangers using the MCP server | Access key required for every token; key ids re-checked on every request, so removing a hash revokes its tokens | Unit tests; live: token refused without a key, consent refuses a wrong key |
| Emergency | Kill switch: `DEMO_DISABLED=1` turns every dynamic route off (503) without a code change; `npx wrangler delete` removes the Worker | Unit test |

Residual risks, by design: anyone can write to the public Swagger Petstore (directly or as the Carol persona), so
pet names can contain text aimed at an AI model. MCP clients must treat tool output as untrusted data (the
server's `instructions` say so). Tokens need an access key, but a key holder can share it, so keys are
a usage gate, not a security boundary: only public data sits behind them. Revoke a leaked key by removing its
hash.

**Cost:** on the Workers **Free** plan nothing is ever billed. Over-limit requests get Cloudflare error 1027 or
1102, and Workers Logs stop ingesting after 0.5 GB/day. On **Workers Paid**, requests beyond the included 10M a
month are billed, and Cloudflare offers no hard spend cap. This deployment is on Paid, so: `workers_dev = false`
and `preview_urls = false` (done; all traffic goes through the zone), the access key (done; without one a
request costs at most a static page or a cheap 401), plus a zone WAF rate-limiting rule for
`mcp.demo.ankurlabs.com` (blocked requests never reach the Worker) and a billing notification, both set in the
dashboard.

## Commands

```bash
make demo-export        # rebuild src/bundle.json after changing config/ or demo/personas.yaml
make demo-edge          # wrangler dev on http://localhost:8787 (ephemeral signing key)
make demo-edge-test     # tsc + vitest (49 tests)
DEMO_ACCESS_KEY=... make demo-edge-smoke URL=https://mcp.demo.ankurlabs.com   # MCP SDK: key gate, personas, OAuth
make demo-edge-deploy   # check bundle, test, wrangler deploy
```

Playground deep links: `/?persona=erin&tool=pokeapi__get_pokemon&run=1` (needs a key saved in the tab).

The UI is light only (`color-scheme: light`).

## First deployment

```bash
cd demo/edge
npm ci
npx wrangler login                                  # once
npx wrangler deploy                                 # creates the Worker and the custom domain
npm run gen-key --silent | npx wrangler secret put SIGNING_JWK
npm run new-access-key   # then put the hash: printf '%s' <hash> | npx wrangler secret put ACCESS_KEY_HASHES
```

`routes = [{ pattern = "mcp.demo.ankurlabs.com", custom_domain = true }]` in `wrangler.toml` makes Cloudflare
create the DNS record and certificate (the zone must be in the same Cloudflare account). Rotating the key
(`gen-key` + `secret put` again) invalidates all demo tokens and client registrations; clients just sign in again.

Free plan limits: 100,000 requests a day and 10 ms CPU per request. Waiting on upstream APIs doesn't count as CPU.
