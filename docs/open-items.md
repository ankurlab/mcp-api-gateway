# Open items and implementation notes (spec section 20)

Checked while building, on 2026-11-29. Re-check these when upgrading or onboarding a new client.

## 1. MCP spec and SDK

- The Python SDK is `mcp` **2.3.x** (pinned `~=2.3.0`). It supports the handshake-era protocol revisions
  (2025-03-26 to 2025-11-25) and the new **2026-07-28** revision (per-request envelope, no `initialize`). The
  gateway works with both: handlers read the authenticated principal from the HTTP request scope, which the SDK
  passes as `ctx.request` on both paths.
- The gateway uses the SDK's **low-level `Server`** (`on_list_tools` / `on_call_tool` constructor handlers) and
  `StreamableHTTPSessionManager(stateless=True, json_response=True)`. It does **not** use the SDK's
  `TokenVerifier`/`AuthSettings`, because the gateway needs provider-specific claim mapping, a tenant check and
  403-vs-401 semantics. Protected resource metadata (RFC 9728) and `WWW-Authenticate` are implemented in
  `auth/resource_metadata.py`.
- The SDK's own DNS-rebinding check is disabled in favour of the gateway's `Origin` check driven by config.

## 2. Client redirect URIs (verify per client)

Registered by default (`mcp_client_redirect_uris`): `https://claude.ai/api/mcp/auth_callback` (Claude),
`http://127.0.0.1:33418` (VS Code loopback), `http://localhost:6274/oauth/callback` (MCP Inspector).

## 3. Entra DCR / CIMD

Entra supports neither, so v1 uses pre-registered clients. The OAuth proxy mode (spec 5.6, Phase 7) is **not
implemented**.

## 4. Log Analytics table

The Terraform-created ACA environment logs to Log Analytics with the classic `ContainerAppConsoleLogs_CL` table.
The alert and the KQL in `operations.md` use it.

## 5. Redis SKU

`azurerm_redis_cache` (Azure Cache for Redis, Basic/Standard). Microsoft is moving customers to Azure Managed
Redis; switch the module to `azurerm_managed_redis` when the region and provider version support it.

## 6. Open-Meteo OpenAPI spec

There is no maintained OpenAPI document at a stable path in the Open-Meteo repository, so
`config/apis/open-meteo/openapi.yaml` is a hand-written 3.1 subset of `/v1/forecast`.

## 7. More open APIs (added 2026-12-19)

`pokeapi`, `worldbank` and `openlibrary` use hand-written OpenAPI 3.1 subsets. REST Countries was the first choice
for country data, but every v3.1 endpoint now redirects to one static file, so the World Bank API is used instead.
Its indicator endpoint (`/country/{code}/indicator/{id}`) returned HTTP 502 for most requests on 2026-12-19; the
country endpoints worked. `upstream.default_query` (new) pins `format=json` for it.

## Deviations from the spec (flagged)

| Spec | Implementation | Why |
|---|---|---|
| 5.7 / 13: `navikt/mock-oauth2-server` | `devtools/mock_issuer.py` (Python, ~250 lines), also used in docker-compose | Needs dynamic roles per token (`make token ROLES=...`), DCR for Inspector, and works without Docker. Same validation path as production. |
| 13: `make dev` = docker compose | `make dev` is docker compose; `make run` runs the same stack without Docker | Docker isn't always available |
| 6.2: `openapi.source` may be a URL | `source` is always the vendored file; the URL goes in `openapi.url` | Keeps the "runtime never fetches specs" rule unambiguous |
| 6.3: `entra_obo`, 5.6 OAuth proxy, Phase 8 admin UI | Not implemented | Phase 7/8 items |
| 7.4: http upstreams only with `tls_verify: false` and dev mode | Implemented as `tls_verify: false` **and** `ENV=local` | "Dev mode" interpreted as the local environment |
| Not in spec: public demo | `demo/edge`: a TypeScript Cloudflare Worker that serves `/mcp` from a bundle exported by the Python gateway (`mcp-gateway export-demo`), with demo personas instead of Entra ID, gated by Ankurlabs-issued access keys | Free hosting for a public demo. Policy decisions still come from the Python engine; differences listed in `demo/edge/README.md` |
| 11.10: custom domain + managed certificate | Custom domain resource created; certificate binding done out of band (documented) | Managed certificate binding isn't fully supported in azurerm |

Not verified in this build (no access from the build machine): the Docker image build and docker-compose run
(the Docker daemon wasn't running), and the real Azure deployment. Terraform passes `terraform validate` for
`bootstrap`, `envs/dev` and `envs/prod`.
