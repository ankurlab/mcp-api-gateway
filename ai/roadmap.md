# Roadmap

Prioritized. When you finish an item, move it to `status.md` and note how it was verified.

## P0: edge demo follow-ups

1. **Dashboard guard rails (owner)**: zone WAF rate-limiting rule for `mcp.demo.ankurlabs.com` and a billing /
   usage notification (Workers Paid has no hard spend cap). Custom domain, `workers_dev = false` and access keys
   are done.
2. **Connect real clients** (Claude custom connector, VS Code, Claude Code) to the demo and record results in
   `docs/connecting-clients.md`. Only the SDK client has been verified.
3. **World Bank indicator endpoint** returned 502 for most calls on 2026-12-19. If it stays broken, drop
   `getIndicator` or swap the API.
4. Optional: a small admin script to list/rotate access-key hashes (today: `npm run new-access-key` + a manual
   `wrangler secret put ACCESS_KEY_HASHES` with the full list).
5. Optional: a Durable Object counter for an exact global daily budget (the binding is approximate); single-use
   OAuth codes would need KV or a Durable Object.

## P0: before the first real deployment

1. **Verify the container build and compose stack.**
   `docker build --target runtime .`, then `make dev` and `make dev-offline`. Run `make demo` against the compose
   stack. Check that the image runs as UID 10001 with a read-only root filesystem.
   *Done when* both stacks pass the demo script and the CI `container` job is green.
2. **First Azure deployment (Phase 5 acceptance).** Follow the README "Deploying to Azure" steps from an empty
   subscription. *Done when* `/readyz` returns 200, Claude and VS Code connect with an Entra user and see only
   role-permitted tools, audit records appear in Log Analytics with the documented KQL, and a second
   `terraform plan` shows no changes. Expect fixes in Terraform (role assignment timing, Key Vault RBAC
   propagation, the custom domain resource).
3. **Verify client details** (record results in `docs/open-items.md` and `docs/connecting-clients.md`):
   Claude's custom connector redirect URI and whether it needs a client secret; VS Code's Entra auth behaviour;
   whether the Azure CLI must be pre-authorized; which ACA log table the environment writes to.
4. **Add `SPEC.md` to the repository** (README and these notes link to it).
5. **Pin GitHub Actions to commit SHAs** (SPEC section 12 says SHOULD).

## P1: Phase 7 hardening

1. **OAuth proxy mode** (SPEC 5.6), only if a target client requires DCR or CIMD with Entra. Isolate it in
   `src/mcp_gateway/auth/oauth_proxy/`, off by default. It is the only case where the gateway issues tokens
   (short-lived, audience-bound, signed with a Key Vault key).
2. **`entra_obo` upstream auth type**: on-behalf-of exchange of the user's token. Add a model to
   `config/models.py`, an implementation in `upstream_auth/`, and pass the user's raw token into the executor
   for this type only. Never forward it otherwise.
3. **Prod rollout**: environment approval, digest promotion, denial alert fired in a test, OTel verified.
4. **e2e nightly** green for 7 days (needs the test app registration described in `docs/entra-setup.md`).
5. **Network hardening options**: private endpoints for Key Vault and ACR (ACR Premium), documented Front Door + WAF.
6. **cosign** image signing in `build-push.yml`, and signature verification before deploy.
7. **Redis**: move the module to Azure Managed Redis when available (`docs/open-items.md` item 5).

## P2: features

1. **Admin UI step 2 (Phase 8)**: policy editing that opens a pull request against `config/policies.yaml`
   (GitOps stays the source of truth). Restricted to `gateway.admin_roles`. Needs a GitHub App or token; design
   the permission model first. Build on `/admin` (`web/routes.py` `admin()`, `templates/admin.html`).
2. **Entra groups overage**: resolve groups via Microsoft Graph when `_claim_names.groups` is present
   (currently treated as empty, see `auth/providers/entra.py`).
3. **`outputSchema`** from 2xx response schemas; `ImageContent` for image responses.
4. **Swagger 2.0** conversion at build time (`fetch-specs`); cookie parameters; multipart bodies.
5. **GraphQL upstreams** (non-goal for v1; MAY later).

## Known gaps and tech debt

- **DNS rebinding vs. the private-IP check** (`tools/executor.py` `_check_url`): the check and the connection
  use separate DNS lookups. Fix with a custom transport that connects to the vetted IP.
- **In-memory rate limiter eviction** is crude (drops the oldest half above 100k keys).
- **Mock issuer** (`devtools/mock_issuer.py`) keeps codes and refresh tokens in memory and accepts any redirect
  URI. That's fine for dev only; it must never ship in the runtime image (the `runtime` target excludes `devtools/`).
- **Coverage gaps**: `upstream_auth/azure_managed_identity.py` (56%), `secrets/keyvault.py` and
  `ratelimit/redis.py` have no tests against real services. Add tests with fakes or testcontainers.
- **checkov** runs with `soft_fail: true`; triage findings and tighten.
- **Terraform custom domain**: the managed certificate binding is out of band (documented).
- **UI**: no manual theme toggle (follows the OS setting); the explorer has no CSV export.
