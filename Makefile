.DEFAULT_GOAL := help
SHELL := /bin/bash
USER ?= alice
ROLES ?= Weather.Reader
GROUPS ?=
TOOL ?=
ARGS ?= {}

.PHONY: help
help: ## Show targets
	@grep -hE '^[a-zA-Z_-]+:.*?## ' $(MAKEFILE_LIST) | awk 'BEGIN {FS = ":.*?## "}; {printf "  \033[36m%-16s\033[0m %s\n", $$1, $$2}'

.PHONY: install
install: ## Install dependencies (uv)
	uv sync

.env:
	cp .env.example .env

# ---------------------------------------------------------------- run locally

.PHONY: dev
dev: .env ## Run the full stack with docker compose (gateway, mock issuer, redis)
	docker compose up --build

.PHONY: dev-offline
dev-offline: .env ## docker compose with Prism mock upstreams (no internet needed)
	PETSTORE_BASE_URL=http://mock-petstore:4010 PETSTORE_TLS_VERIFY=false \
	OPEN_METEO_BASE_URL=http://mock-open-meteo:4011 OPEN_METEO_TLS_VERIFY=false \
	UPSTREAM_ALLOW_PRIVATE_NETWORK=true docker compose --profile offline up --build

.PHONY: run
run: .env ## Run mock issuer + gateway on the host, no Docker (RELOAD=1 for autoreload)
	./devtools/run_local.sh

.PHONY: stop
stop: ## Stop a stack started with `make run` and free ports 8000/8080
	@./devtools/stop_local.sh

.PHONY: issuer
issuer: ## Run only the mock OIDC issuer on :8080
	uv run python devtools/mock_issuer.py

.PHONY: token
token: ## Print a bearer token: make token USER=bob ROLES=Pets.Reader
	@uv run --quiet python devtools/get_token.py --user "$(USER)" --roles "$(ROLES)" --groups "$(GROUPS)"

.PHONY: client
client: ## Call the local gateway: make client USER=bob ROLES=Pets.Reader [TOOL=x ARGS='{..}']
	@uv run --quiet python devtools/mcp_client.py --user "$(USER)" --roles "$(ROLES)" $(if $(TOOL),--tool "$(TOOL)" --args '$(ARGS)')

.PHONY: demo
demo: ## Run the spec's demo script (users A/B/C) against the local gateway
	@uv run --quiet python devtools/demo.py

.PHONY: inspector
inspector: ## Launch MCP Inspector pointed at the local gateway
	npx -y @modelcontextprotocol/inspector --transport http --server-url http://localhost:8000/mcp

# ---------------------------------------------------------------- quality

.PHONY: lint
lint: ## ruff + mypy
	uv run ruff check src tests devtools
	uv run ruff format --check src tests devtools
	uv run mypy src

.PHONY: fmt
fmt: ## Auto-format
	uv run ruff check --fix src tests devtools
	uv run ruff format src tests devtools

.PHONY: test
test: ## Unit + integration tests with coverage
	uv run pytest tests/unit tests/integration --cov --cov-report=term-missing:skip-covered

.PHONY: validate
validate: ## Validate config (local overlay and production config)
	uv run mcp-gateway validate --env local
	uv run mcp-gateway validate --env prod --allow-missing-env

.PHONY: tools
tools: ## List generated tools
	uv run mcp-gateway tools

.PHONY: tools-preview
tools-preview: tools

.PHONY: explain
explain: ## Explain access: make explain ROLES=Pets.Reader
	uv run mcp-gateway explain --roles "$(ROLES)" --groups "$(GROUPS)"

.PHONY: gen-schemas
gen-schemas: ## Regenerate schemas/*.json from the Pydantic models
	uv run mcp-gateway gen-schemas

.PHONY: update-golden
update-golden: ## Regenerate golden tool files
	uv run pytest tests/unit/test_golden.py --update-golden

.PHONY: demo-export
demo-export: ## Rebuild the edge demo bundle (demo/edge/src/bundle.json) from config/
	uv run mcp-gateway export-demo

.PHONY: demo-edge
demo-edge: demo-export ## Run the edge demo locally with wrangler (http://localhost:8787)
	cd demo/edge && npm install && npm run dev

.PHONY: demo-edge-test
demo-edge-test: ## Typecheck and test the edge demo Worker
	cd demo/edge && npx tsc --noEmit && npx vitest run

.PHONY: demo-edge-smoke
demo-edge-smoke: ## SDK smoke test against an edge demo: make demo-edge-smoke URL=https://mcp.demo.ankurlabs.com
	uv run python devtools/edge_smoke.py --url "$(or $(URL),http://localhost:8787)"

.PHONY: demo-edge-deploy
demo-edge-deploy: ## Deploy the edge demo to Cloudflare (needs `wrangler login` and the SIGNING_JWK secret)
	uv run mcp-gateway export-demo --check
	cd demo/edge && npx tsc --noEmit && npx vitest run && npx wrangler deploy

.PHONY: docker-build
docker-build: ## Build the production image
	docker build -t mcp-gateway:local .
