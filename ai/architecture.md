# Architecture

## Code map (`src/mcp_gateway/`)

| Path | Responsibility |
|---|---|
| `main.py` | `create_app(settings, overrides)`: loads config (fail fast), builds registry + policy, wires auth, executor, rate limiter, audit, MCP session manager, web routes. `AppOverrides` are test seams only. |
| `settings.py` | Env-driven runtime settings (`ENV`, `CONFIG_DIR`, `LOG_LEVEL`, `GIT_SHA`). |
| `config/models.py` | Pydantic models for `gateway.yaml`, `api.yaml`, `policies.yaml` (`extra="forbid"`). Also generates `schemas/*.json`. |
| `config/loader.py` | Overlay merge (`gateway.<env>.yaml`, `null` deletes), `${VAR}` / `${VAR:-default}` interpolation, readable errors. |
| `config/cli.py` | `mcp-gateway validate / tools / explain / fetch-specs / gen-schemas / serve`. |
| `openapi/loader.py` | OpenAPI 3.0/3.1 loading, `$ref` resolution (local + relative files inside the API folder), recursion cut at depth 3. |
| `openapi/generator.py` | Operations → `ToolDefinition` (flat input schema, include/exclude, overrides, annotations). |
| `openapi/naming.py` | Tool naming (`<api>__<op>`, 64-char limit with hash suffix). |
| `tools/registry.py` | Tool name → (definition, API config); converts to MCP `Tool`. |
| `tools/executor.py` | Builds and sends upstream requests, with SSRF controls, redirects, size caps and timeouts. |
| `tools/response.py` | Upstream response → `CallToolResult`. |
| `policy/engine.py` | Compiles policies into a per-tool rule index; `evaluate()` / `explain()`; per-principal tool list cache. |
| `auth/verifier.py` | JWT validation + JWKS cache; `verify_access_token`, `verify_id_token`. |
| `auth/providers/` | `entra.py`, `generic_oidc.py`: issuer, audiences, claim mapping, provider checks. |
| `auth/middleware.py` | ASGI guard for `/mcp`: Origin check, CORS for allowed origins, bearer auth, puts the `Principal` in the ASGI scope. |
| `auth/resource_metadata.py` | RFC 9728 document and the `WWW-Authenticate` header. |
| `auth/web_session.py` | Landing page OIDC login (code + PKCE), encrypted session cookie, CSRF tokens. |
| `mcp_server.py` | Low-level MCP `Server`; `ToolPipeline` implements list filtering and the `tools/call` pipeline. |
| `upstream_auth/` | none, api_key, bearer, basic, oauth2_client_credentials, azure_managed_identity. |
| `secrets/` | `env` (local) and `keyvault` providers with a TTL cache; resolved values are registered with the log scrubber. |
| `ratelimit/` | Token buckets: `memory` (per replica) and `redis` (atomic Lua). |
| `audit/logger.py` | JSON logging, audit records, redaction, secret scrubbing. |
| `web/` | Routes (`/`, `/auth/*`, `/api/me`, `/admin`, health, metadata), Jinja templates, static CSS/JS. |

`demo/export.py`: builds the edge demo bundle (tools + per-persona decisions from the real engine; refuses
secrets and non-https upstreams).

**Edge demo (`demo/edge`, TypeScript Worker):** `src/index.ts` router, `mcp.ts` stateless JSON-RPC, `auth.ts` +
`jwt.ts` ES256 tokens, `oauth.ts` stateless AS (DCR/authorize/token as typed JWTs), `pipeline.ts` (mirror of
`ToolPipeline` + `shape_response`), `executor.ts` (mirror of `tools/executor.py`), `schema.ts`, `ratelimit.ts`.
Policy is a lookup in `bundle.json`; never add policy logic to the Worker. When you change the executor, pipeline
or response shaping in Python, mirror it in the Worker (or note why not in `demo/edge/README.md`).

Other folders: `config/` (gateway, policies, `apis/<id>/`), `devtools/` (mock issuer, token helper, MCP client,
demo, local launcher), `tests/`, `infra/` (Terraform), `.github/workflows/`.

## Request flow: `tools/call`

1. `McpAuthMiddleware`: Origin allowed? Token only in the header? JWT valid (signature, iss, aud, exp/nbf, tenant,
   scope)? Then `scope["gateway.principal"] = Principal`.
2. MCP SDK dispatches to `on_call_tool`. The handler reads the principal from `ctx.request.scope`.
3. `ToolPipeline.call_tool`: lookup → `policy.evaluate` (deny and unknown give the same error) → rate limit buckets
   → JSON Schema validation → `executor.execute` → `shape_response` → one audit record.

`tools/list` returns `policy.allowed_tool_names(principal)` (cached for 5 minutes per roles+groups+oid hash).

## Security invariants (never break these)

1. **Default deny; explicit deny wins.** `tools/call` re-evaluates the policy on every call.
2. **Same error for forbidden and unknown tools** (`Unknown tool: <name>`); only the audit record distinguishes them.
3. **No token passthrough.** The user's token never reaches an upstream. Upstreams get service credentials.
4. **Tokens only in `Authorization: Bearer`.** `?access_token=` is rejected. The session cookie is never accepted on `/mcp`.
5. **Audience, issuer, tenant, algorithm (`RS256`/`ES256`) and scope are validated.** No "auth disabled" mode exists or
   may be added; local dev uses a real (mock) issuer.
6. **Policies match method + path template**, never the concrete URL.
7. **SSRF:** fixed base URL per API; path params percent-encoded (incl. `/` and dot segments); host allow-list
   checked after URL build and on every redirect; public IPs only unless `allow_private_network`; https only
   (http only with `tls_verify: false` and `ENV=local`).
8. **Secrets** are `secret://` references only (literals are rejected by the loader), never logged, never in
   Terraform for upstream APIs. Audit `arguments` are null unless `log_arguments: true`, and then redacted.
9. **Startup fails fast** on any config, OpenAPI or policy error.
10. **Config is baked into the image**; the runtime never fetches specs from the network.

## Gotchas learned the hard way

- **MCP SDK 2.x** (`mcp~=2.3`) differs from 1.x: `Server(name, on_list_tools=..., on_call_tool=...)` instead of
  decorators; types live in `mcp_types`; the client uses `httpx2`, not `httpx`.
- **Two protocol eras:** handshake-era (2025-xx, `initialize`) and 2026-07-28 (per-request envelope). Both pass the
  Starlette request as `ctx.request`.
- **Don't use a ContextVar for the principal:** the stateless session manager runs handlers in its own task group,
  so ContextVars set in middleware don't propagate. Use the ASGI scope.
- **Tests:** the app lifespan owns an anyio task group, which must be entered and exited in one task.
  `tests/conftest.py` hosts the lifespan in a dedicated task for that reason.
- **Never name a script `token.py`** (or `json.py`, etc.) in `devtools/`: it shadows the stdlib module for every
  script in that folder.
- **Docker inside compose:** tokens carry `iss=http://localhost:8080` while the gateway reaches the issuer at
  `http://oidc:8080`. The mock issuer returns server-facing URLs based on the request host, and
  `OIDC_DISCOVERY_URL` points the gateway at the internal address.
- **CSP is strict** (`default-src 'self'`): no inline scripts, and no `style=""` attributes in templates.
- **WHATWG URL normalises `%2E%2E` to `..`** (Workers, browsers, `fetch`), unlike httpx. The Worker rejects
  `.`/`..` path values and checks the segment count; don't port path encoding naively.
- **`wrangler dev` rewrites Host and Origin** to the custom-domain route unless run with
  `--local-upstream localhost:8787` (`npm run dev` does this).
- **CSS class `.skip` is the skip link** (positioned off-screen) in the demo UI; don't reuse it.
- **Headless Chrome won't render narrower than 500px.** For phone-width screenshots, put the page in a 375px iframe
  (see `working-guide.md`).
