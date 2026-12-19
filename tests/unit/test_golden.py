"""Golden tests: generated tools for the demo APIs and edge-case fixtures (`--update-golden` to rewrite)."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from mcp_gateway.config.loader import load_config
from mcp_gateway.config.models import ApiConfig
from mcp_gateway.openapi.generator import generate_tools
from mcp_gateway.openapi.loader import load_openapi
from tests.conftest import CONFIG_DIR, FIXTURES

GOLDEN = Path(__file__).resolve().parents[1] / "golden"


def _compare(name: str, data: object, update: bool) -> None:
    path = GOLDEN / f"{name}.json"
    text = json.dumps(data, indent=2, sort_keys=True, ensure_ascii=False) + "\n"
    if update or not path.exists():
        path.write_text(text)
        if not update:
            pytest.fail(f"golden file {path.name} did not exist; created it (re-run)")
        return
    assert json.loads(path.read_text()) == data, f"generated tools differ from {path.name}; run `make update-golden`"


@pytest.mark.parametrize("api_id", ["open-meteo", "petstore", "pokeapi", "worldbank", "openlibrary"])
def test_demo_api_golden(api_id: str, request: pytest.FixtureRequest, monkeypatch: pytest.MonkeyPatch) -> None:
    for k in (
        "PETSTORE_BASE_URL",
        "OPEN_METEO_BASE_URL",
        "POKEAPI_BASE_URL",
        "WORLDBANK_BASE_URL",
        "OPENLIBRARY_BASE_URL",
    ):
        monkeypatch.delenv(k, raising=False)
    cfg = load_config(CONFIG_DIR, env="local")
    loaded = next(a for a in cfg.apis if a.config.id == api_id)
    result = generate_tools(loaded.config, load_openapi(loaded.spec_path))
    _compare(api_id, [t.to_golden() for t in result.tools], request.config.getoption("--update-golden"))


def test_edge_cases_golden(request: pytest.FixtureRequest) -> None:
    api = ApiConfig.model_validate(
        {
            "id": "edge",
            "display_name": "Edge",
            "openapi": {"source": "edge_cases.yaml"},
            "upstream": {"base_url": "https://api.example.com"},
        }
    )
    result = generate_tools(api, load_openapi(FIXTURES / "specs" / "edge_cases.yaml"))
    data = {"tools": [t.to_golden() for t in result.tools], "warnings": result.warnings}
    _compare("edge_cases", data, request.config.getoption("--update-golden"))
