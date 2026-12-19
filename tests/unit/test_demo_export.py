"""Edge demo bundle: decisions come from the real policy engine, no secrets leak, the committed bundle is current."""

from __future__ import annotations

import json
from pathlib import Path

import pytest
from typer.testing import CliRunner

from mcp_gateway.auth.principal import Principal
from mcp_gateway.config.cli import app
from mcp_gateway.config.loader import ConfigError, load_config
from mcp_gateway.demo.export import DemoConfig, Persona, build_bundle, load_demo_config, render_bundle
from mcp_gateway.policy.engine import PolicyEngine
from mcp_gateway.tools.registry import build_registry
from tests.conftest import CONFIG_DIR

REPO = CONFIG_DIR.parent
PERSONAS = REPO / "demo" / "personas.yaml"
BUNDLE = REPO / "demo" / "edge" / "src" / "bundle.json"


@pytest.fixture(scope="module")
def bundle() -> dict:  # type: ignore[type-arg]
    return build_bundle(CONFIG_DIR, load_demo_config(PERSONAS))


def test_committed_bundle_is_up_to_date(bundle: dict) -> None:  # type: ignore[type-arg]
    assert BUNDLE.read_text() == render_bundle(bundle), "run `make demo-export`"


def test_decisions_match_policy_engine(bundle: dict) -> None:  # type: ignore[type-arg]
    cfg = load_config(CONFIG_DIR, env="local")
    registry, _ = build_registry(cfg)
    policy = PolicyEngine.compile(cfg.policies, registry)
    for p in bundle["personas"]:
        principal = Principal(user_id="x", roles=tuple(p["roles"]), groups=tuple(p["groups"]))
        assert set(p["decisions"]) == set(registry.names())
        for name, d in p["decisions"].items():
            assert d["effect"] == policy.evaluate(principal, name).effect, (p["id"], name)


def test_bundle_has_no_secrets(bundle: dict) -> None:  # type: ignore[type-arg]
    text = render_bundle(bundle)
    assert "secret://" not in text
    assert bundle["apis"]["petstore"]["upstream_auth"] == "dropped"
    assert all(a["base_url"].startswith("https://") for a in bundle["apis"].values())


def test_deletes_denied_for_everyone(bundle: dict) -> None:  # type: ignore[type-arg]
    for p in bundle["personas"]:
        assert p["decisions"]["petstore__delete_pet"]["effect"] == "deny"


def test_api_with_credential_is_refused() -> None:
    demo = DemoConfig(personas=[Persona(id="a", name="A", title="t", roles=["Pets.Reader"])])
    with pytest.raises(ConfigError, match="petstore: upstream_auth 'api_key' cannot be exported"):
        build_bundle(CONFIG_DIR, demo)


def test_unknown_role_and_drop_target_refused() -> None:
    demo = DemoConfig(
        drop_upstream_auth=["petstore", "nope"],
        personas=[Persona(id="a", name="A", title="t", roles=["Typo.Reader"])],
    )
    with pytest.raises(ConfigError) as e:
        build_bundle(CONFIG_DIR, demo)
    assert "role 'Typo.Reader'" in str(e.value)
    assert "unknown api 'nope'" in str(e.value)


def test_cli_check(tmp_path: Path) -> None:
    out = tmp_path / "bundle.json"
    args = ["export-demo", "--config-dir", str(CONFIG_DIR), "--personas", str(PERSONAS), "--out", str(out)]
    assert CliRunner().invoke(app, [*args, "--check"]).exit_code == 1
    assert CliRunner().invoke(app, args).exit_code == 0
    assert json.loads(out.read_text())["version"] == 1
    assert CliRunner().invoke(app, [*args, "--check"]).exit_code == 0
