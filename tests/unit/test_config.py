"""Config models and loader: valid/invalid configs fail with clear messages (spec 6)."""

from __future__ import annotations

import shutil
from pathlib import Path

import pytest
import yaml

from mcp_gateway.config.loader import ConfigError, deep_merge, interpolate, load_config
from mcp_gateway.config.models import ApiConfig, PolicyConfig
from tests.conftest import CONFIG_DIR


@pytest.fixture
def cfg_dir(tmp_path: Path) -> Path:
    d = tmp_path / "config"
    shutil.copytree(CONFIG_DIR, d)
    return d


def edit_yaml(path: Path, fn: object) -> None:
    data = yaml.safe_load(path.read_text())
    fn(data)  # type: ignore[operator]
    path.write_text(yaml.safe_dump(data))


def problems(cfg_dir: Path) -> str:
    with pytest.raises(ConfigError) as e:
        load_config(cfg_dir, env="local")
    return str(e.value)


def test_repo_config_is_valid() -> None:
    cfg = load_config(CONFIG_DIR, env="local")
    assert {a.config.id for a in cfg.apis} == {"open-meteo", "openlibrary", "petstore", "pokeapi", "worldbank"}
    assert cfg.gateway.auth.provider == "generic_oidc"
    assert cfg.gateway.auth.entra is None  # removed by the overlay's `null`


def test_production_config_requires_env(monkeypatch: pytest.MonkeyPatch) -> None:
    for k in ("PUBLIC_BASE_URL", "ENTRA_TENANT_ID", "ENTRA_CLIENT_ID", "KEY_VAULT_URI"):
        monkeypatch.delenv(k, raising=False)
    with pytest.raises(ConfigError, match="ENTRA_TENANT_ID is not set"):
        load_config(CONFIG_DIR, env="prod")
    cfg = load_config(CONFIG_DIR, env="prod", allow_missing_env=True)
    assert cfg.gateway.auth.provider == "entra"


def test_production_config_with_env(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("PUBLIC_BASE_URL", "https://mcp.example.com/")
    monkeypatch.setenv("ENTRA_TENANT_ID", "tid")
    monkeypatch.setenv("ENTRA_CLIENT_ID", "cid")
    monkeypatch.setenv("KEY_VAULT_URI", "https://kv.vault.azure.net/")
    cfg = load_config(CONFIG_DIR, env="prod")
    assert cfg.gateway.gateway.public_base_url == "https://mcp.example.com"
    assert cfg.gateway.auth.entra is not None
    assert cfg.gateway.auth.entra.audiences == ["api://cid", "cid"]
    assert cfg.gateway.auth.entra.allow_app_tokens is False


def test_unknown_key_rejected(cfg_dir: Path) -> None:
    edit_yaml(cfg_dir / "apis/petstore/api.yaml", lambda d: d["upstream"].update(base_ulr="x"))
    msg = problems(cfg_dir)
    assert "upstream.base_ulr: unknown key (check for typos)" in msg
    assert "petstore/api.yaml" in msg


def test_literal_secret_rejected(cfg_dir: Path) -> None:
    edit_yaml(cfg_dir / "apis/petstore/api.yaml", lambda d: d["upstream_auth"].update(value="hunter2"))
    assert "must be a reference like 'secret://" in problems(cfg_dir)


def test_env_interpolation_in_secret_rejected() -> None:
    errs: list[str] = []
    interpolate({"a": "secret://${X}"}, source="s", allow_missing=False, problems=errs)
    assert errs and "not allowed in secret references" in errs[0]


def test_bad_api_id_rejected() -> None:
    with pytest.raises(ValueError, match="api id"):
        ApiConfig.model_validate(
            {"id": "Bad_ID", "display_name": "x", "openapi": {"source": "a"}, "upstream": {"base_url": "https://x"}}
        )


def test_api_id_must_match_folder(cfg_dir: Path) -> None:
    edit_yaml(cfg_dir / "apis/petstore/api.yaml", lambda d: d.update(id="pets"))
    assert "must equal its folder name 'petstore'" in problems(cfg_dir)


def test_url_source_must_be_vendored(cfg_dir: Path) -> None:
    edit_yaml(cfg_dir / "apis/petstore/api.yaml", lambda d: d["openapi"].update(source="https://x/openapi.json"))
    assert "must be a vendored file" in problems(cfg_dir)


def test_allowed_hosts_must_include_base_host() -> None:
    with pytest.raises(ValueError, match="allowed_hosts must include"):
        ApiConfig.model_validate(
            {
                "id": "ab",
                "display_name": "x",
                "openapi": {"source": "a"},
                "upstream": {"base_url": "https://a.test", "allowed_hosts": ["b.test"]},
            }
        )


def test_policy_default_must_be_deny() -> None:
    with pytest.raises(ValueError, match="deny"):
        PolicyConfig.model_validate({"version": 1, "default": "allow"})


def test_duplicate_rule_ids_rejected() -> None:
    rule = {"id": "r", "principals": ["*"], "effect": "allow", "api": "*"}
    with pytest.raises(ValueError, match="duplicate rule id"):
        PolicyConfig.model_validate({"version": 1, "default": "deny", "rules": [rule, rule]})


def test_deep_merge_null_deletes() -> None:
    assert deep_merge({"a": {"b": 1, "c": 2}, "d": 1}, {"a": {"b": None, "e": 3}}) == {"a": {"c": 2, "e": 3}, "d": 1}


def test_interpolation_default_and_missing(monkeypatch: pytest.MonkeyPatch) -> None:
    monkeypatch.setenv("SET_VAR", "v")
    monkeypatch.delenv("UNSET_VAR", raising=False)
    errs: list[str] = []
    out = interpolate(["${SET_VAR}", "${UNSET_VAR:-d}", "${UNSET_VAR}"], source="s", allow_missing=False, problems=errs)
    assert out[:2] == ["v", "d"]
    assert errs == ["s: environment variable UNSET_VAR is not set (referenced as ${UNSET_VAR})"]


def test_disabled_api_is_skipped(cfg_dir: Path) -> None:
    edit_yaml(cfg_dir / "apis/open-meteo/api.yaml", lambda d: d.update(enabled=False))
    edit_yaml(cfg_dir / "policies.yaml", lambda d: d.update(rules=[r for r in d["rules"] if r["id"] != "weather-read"]))
    cfg = load_config(cfg_dir, env="local")
    assert "open-meteo" not in [a.config.id for a in cfg.apis]
    assert "petstore" in [a.config.id for a in cfg.apis]


def test_schemas_are_up_to_date() -> None:
    import json

    from mcp_gateway.config.models import json_schemas

    schema_dir = CONFIG_DIR.parent / "schemas"
    for name, schema in json_schemas().items():
        assert json.loads((schema_dir / name).read_text()) == schema, f"{name} is stale; run `make gen-schemas`"
