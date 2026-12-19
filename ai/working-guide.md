# Working guide

## Setup and everyday commands

```bash
make install        # uv sync (Python 3.12)
make run            # mock issuer :8080 + gateway :8000, no Docker (RELOAD=1 for autoreload)
make stop           # stop that stack and free ports 8000/8080
make dev            # same stack in docker compose (+ Redis); make dev-offline adds Prism mocks
make demo           # spec demo script against the running gateway
make client USER=bob ROLES=Pets.Reader [TOOL=... ARGS='{...}']
make token USER=alice ROLES=Weather.Reader
make test           # unit + integration with coverage
make lint           # ruff check + format check + mypy --strict
make validate       # config validation (local overlay and prod config)
make gen-schemas    # after changing config/models.py
make update-golden  # after intentional changes to tool generation
```

Demo users in the mock issuer login form: alice (`Weather.Reader`), bob (`Pets.Reader`), carol (`Pets.Admin`),
dave (no roles), admin (`Gateway.Admin`, `Weather.Reader`).

Edge demo: `make demo-export` after any change to `config/` or `demo/personas.yaml` (CI checks it),
`make demo-edge` (wrangler dev on :8787), `make demo-edge-test`, `DEMO_ACCESS_KEY=... make demo-edge-smoke URL=...` (local key: `local-dev-key-0001`),
`make demo-edge-deploy`. Playground deep links: `/?persona=erin&tool=pokeapi__get_pokemon&run=1`.

## Tests: where things go

| Change | Add or extend |
|---|---|
| Config model or loader | `tests/unit/test_config.py`, then `make gen-schemas` |
| Tool generation | `tests/unit/test_generator.py` (+ a fixture in `tests/fixtures/specs/`), then `make update-golden` and review the diff |
| Policy engine semantics | `tests/unit/test_policy.py` |
| `config/policies.yaml` | `tests/policy_cases/*.yaml` (required for every policy change) |
| Auth, executor, pipeline, audit | `tests/integration/test_gateway_*.py`, using the `gateway` fixture (in-process app, fake issuer, fake upstream) |
| Landing page or admin UI | `tests/integration/test_landing.py` (the `login()` helper; set `gateway.issuer.login_user` / `login_roles` for other users) |
| Deployed environment | `tests/e2e/` (skipped without `E2E_GATEWAY_URL` / `E2E_TOKEN`) |

Integration tests never hit the network: upstreams use `httpx.MockTransport` via `AppOverrides`, and DNS uses a
fake resolver.

## Verifying UI changes visually

Tests check behaviour, not looks. For any template or CSS change:

1. `make run`, sign in through the mock issuer, and save the rendered HTML (e.g. with an `httpx.Client` that
   follows the login flow). Rewrite `/static/` links to `file://<repo>/src/mcp_gateway/web/static/`.
2. Screenshot with headless Chrome:
   ```bash
   CH="/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"
   "$CH" --headless=new --hide-scrollbars --allow-file-access-from-files \
     --blink-settings=preferredColorScheme=1 --window-size=1280,1600 --screenshot=out.png file:///path/page.html
   # dark mode: --force-dark-mode --blink-settings=preferredColorScheme=0
   ```
3. For phone width, wrap the page in `<iframe width="375">`, because headless Chrome won't go below 500px.
4. Check both themes, desktop and 375px, and the empty and error states.

UI rules: server-rendered Jinja, no framework, no third-party assets, no inline scripts or styles (CSP), every
page usable without JavaScript, semantic HTML with visible focus states.

## Definition of done

- `make lint test validate` green; `mcp-gateway gen-schemas --check` passes.
- Security-critical packages keep ≥ 85% coverage (CI gate).
- New behaviour covered by tests; MUST requirements in SPEC.md have a test.
- User docs (`README.md`, `docs/`) updated if behaviour or setup changed.
- `ai/` updated: `status.md`, `roadmap.md` (and `architecture.md` if structure changed).
- Deviations from SPEC.md recorded in `docs/open-items.md`.

## Conventions

- Python 3.12, type hints everywhere (`mypy --strict`), ruff (line length 120).
- Config is validated by Pydantic with `extra="forbid"`; error messages name the file and key path.
- Logs are JSON via `logging` with `extra={"data": {...}}`; never log tokens, secrets, cookies or upstream URLs.
- Don't commit or push unless the user asks.
