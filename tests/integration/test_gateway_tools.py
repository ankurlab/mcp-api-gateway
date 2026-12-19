"""tools/list filtering, tools/call enforcement, executor safety, rate limits and audit (spec 9, 10, 16)."""

from __future__ import annotations

import asyncio
import json
import logging
from typing import Any

import httpx
import pytest

from mcp_gateway.config.models import Rate
from tests.conftest import PETSTORE_KEY, GatewayHarness

PET_URL = "https://petstore3.swagger.io/api/v3/pet"
METEO_URL = "https://api.open-meteo.com/v1/forecast"


def text(result: Any) -> str:
    return "\n".join(getattr(c, "text", "") for c in result.content)


async def list_names(gw: GatewayHarness, roles: list[str]) -> list[str]:
    async with gw.mcp(gw.issuer.mint(roles=roles)) as client:
        return sorted(t.name for t in (await client.list_tools()).tools)


async def call(gw: GatewayHarness, roles: list[str], tool: str, args: dict[str, Any], user: str = "alice") -> Any:
    async with gw.mcp(gw.issuer.mint(user=user, roles=roles)) as client:
        return await client.call_tool(tool, args)


# ------------------------------------------------------------------------------------------- listing


async def test_list_filtered_per_role(gateway: GatewayHarness) -> None:
    assert await list_names(gateway, ["Weather.Reader"]) == ["open_meteo__forecast"]
    assert await list_names(gateway, ["Pets.Reader"]) == [
        "petstore__find_pets_by_status",
        "petstore__find_pets_by_tags",
        "petstore__get_inventory",
        "petstore__get_pet",
    ]
    admin = await list_names(gateway, ["Pets.Admin"])
    assert "petstore__add_pet" in admin
    assert not any("delete" in n for n in admin)
    assert await list_names(gateway, []) == []


async def test_listed_tools_carry_schema_and_annotations(gateway: GatewayHarness) -> None:
    async with gateway.mcp(gateway.issuer.mint(roles=["Pets.Reader"])) as client:
        tools = {t.name: t for t in (await client.list_tools()).tools}
    t = tools["petstore__get_pet"]
    assert t.input_schema["required"] == ["petId"]
    assert t.input_schema["additionalProperties"] is False
    assert t.annotations is not None and t.annotations.read_only_hint is True
    assert t.description.endswith("HTTP: GET /pet/{petId}")


# ------------------------------------------------------------------------------------------- enforcement


async def test_call_allowed_tool_hits_upstream_with_service_credentials(gateway: GatewayHarness) -> None:
    gateway.upstream.on("GET", f"{PET_URL}/7", lambda r: {"id": 7, "name": "Rex"})
    token = gateway.issuer.mint(roles=["Pets.Reader"])
    async with gateway.mcp(token) as client:
        result = await client.call_tool("petstore__get_pet", {"petId": 7})
    assert not result.is_error
    assert json.loads(text(result)) == {"id": 7, "name": "Rex"}
    assert result.structured_content == {"id": 7, "name": "Rex"}
    req = gateway.upstream.requests[-1]
    assert req.headers["api_key"] == PETSTORE_KEY  # gateway-held service credential
    assert token not in str(req.headers)  # never token passthrough
    assert "authorization" not in {k.lower() for k in req.headers}
    rec = gateway.audit_records()[-1]
    assert rec["decision"] == "allow" and rec["outcome"] == "success"
    assert rec["matched_rules"] == ["pets-read"]
    assert rec["http"] == {"method": "GET", "path_template": "/pet/{petId}", "upstream_status": 200}


async def test_calling_unlisted_tool_is_denied_and_audited(gateway: GatewayHarness) -> None:
    result = await call(gateway, ["Pets.Reader"], "petstore__add_pet", {"body": {"name": "x", "photoUrls": []}})
    assert result.is_error
    assert text(result) == "Unknown tool: petstore__add_pet"
    assert gateway.upstream.requests == []
    rec = gateway.audit_records()[-1]
    assert rec["decision"] == "deny"
    assert rec["api"] == "petstore"


async def test_unknown_tool_same_message_but_audited_not_found(gateway: GatewayHarness) -> None:
    result = await call(gateway, ["Pets.Admin"], "petstore__nope", {})
    assert result.is_error and text(result) == "Unknown tool: petstore__nope"
    assert gateway.audit_records()[-1]["decision"] == "not_found"


async def test_explicit_deny_beats_allow(gateway: GatewayHarness) -> None:
    result = await call(gateway, ["Pets.Admin", "Gateway.Admin"], "petstore__delete_pet", {"petId": 1})
    assert result.is_error
    rec = gateway.audit_records()[-1]
    assert rec["decision"] == "deny" and rec["matched_rules"] == ["no-deletes-ever"]


async def test_invalid_arguments_rejected_before_upstream(gateway: GatewayHarness) -> None:
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": "not-a-number"})
    assert result.is_error and text(result).startswith("Invalid arguments")
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1, "extra": 1})
    assert result.is_error
    assert gateway.upstream.requests == []
    assert gateway.audit_records()[-1]["decision"] == "invalid_args"


async def test_query_serialization_for_forecast(gateway: GatewayHarness) -> None:
    gateway.upstream.on("GET", METEO_URL, lambda r: {"ok": True})
    args = {"latitude": 60.17, "longitude": 24.94, "daily": ["temperature_2m_max", "temperature_2m_min"]}
    result = await call(gateway, ["Weather.Reader"], "open_meteo__forecast", args)
    assert not result.is_error
    q = gateway.upstream.requests[-1].url.params
    assert q["latitude"] == "60.17"
    assert q["daily"] == "temperature_2m_max,temperature_2m_min"  # style=form, explode=false


# ------------------------------------------------------------------------------------------- executor safety


@pytest.mark.parametrize(
    ("value", "expected_path"),
    [
        ("../store/inventory", "/api/v3/pet/..%2Fstore%2Finventory"),
        ("..", "/api/v3/pet/%2E%2E"),
        ("a/b?c#d", "/api/v3/pet/a%2Fb%3Fc%23d"),
    ],
)
async def test_path_params_are_encoded(gateway: GatewayHarness, value: str, expected_path: str) -> None:
    from mcp_gateway.tools.executor import encode_path_value

    tool = gateway.state.registry.get("petstore__get_pet").definition
    _, url, _, _, _ = gateway.state.pipeline.executor.build(tool, {"petId": value}, {})
    assert url.endswith(expected_path.removeprefix("/api/v3"))
    assert "/" not in encode_path_value(value)
    raw = httpx.URL(url).raw_path.decode()
    assert raw == expected_path


async def test_upstream_error_is_tool_error_not_protocol_error(gateway: GatewayHarness) -> None:
    gateway.upstream.on("GET", f"{PET_URL}/1", lambda r: httpx.Response(500, text="boom"))
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error and text(result) == "HTTP 500: boom"
    assert gateway.audit_records()[-1]["outcome"] == "upstream_error"


async def test_upstream_timeout(gateway: GatewayHarness) -> None:
    async def slow(_: httpx.Request) -> httpx.Response:
        await asyncio.sleep(2)
        return httpx.Response(200, json={})

    gateway.upstream.on("GET", f"{PET_URL}/1", slow)
    gateway.state.pipeline.executor.apis["petstore"].timeout = 0.2
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error and "timed out" in text(result)
    assert gateway.audit_records()[-1]["outcome"] == "timeout"


async def test_response_truncated_at_byte_cap(gateway: GatewayHarness) -> None:
    gateway.upstream.on(
        "GET", f"{PET_URL}/1", lambda r: httpx.Response(200, text="x" * 5000, headers={"content-type": "text/plain"})
    )
    gateway.state.pipeline.executor.limits.max_response_bytes = 1000
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert not result.is_error
    assert text(result).startswith("x" * 1000)
    assert "[truncated: 5000 bytes total]" in text(result)
    assert gateway.audit_records()[-1]["bytes"]["truncated"] is True


async def test_output_truncated_at_char_cap(gateway: GatewayHarness) -> None:
    big = {"items": ["y" * 100] * 500}
    gateway.upstream.on("GET", f"{PET_URL}/findByStatus", lambda r: big)
    result = await call(gateway, ["Pets.Reader"], "petstore__find_pets_by_status", {"status": "available"})
    assert "output exceeded 20000 characters" in text(result)  # per-operation override in api.yaml
    assert result.structured_content is None


async def test_redirect_to_foreign_host_blocked(gateway: GatewayHarness) -> None:
    gateway.upstream.on(
        "GET", f"{PET_URL}/1", lambda r: httpx.Response(302, headers={"location": "https://evil.test/steal"})
    )
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error and "not in allowed_hosts" in text(result)
    assert all(r.url.host != "evil.test" for r in gateway.upstream.requests)


async def test_redirect_within_allowed_host_followed(gateway: GatewayHarness) -> None:
    gateway.upstream.on("GET", f"{PET_URL}/1", lambda r: httpx.Response(301, headers={"location": "/api/v3/pet/2"}))
    gateway.upstream.on("GET", f"{PET_URL}/2", lambda r: {"id": 2})
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert not result.is_error and json.loads(text(result)) == {"id": 2}


async def test_private_network_targets_blocked(gateway: GatewayHarness) -> None:
    async def private(host: str, port: int) -> list[str]:
        return ["10.0.0.5"]

    gateway.state.pipeline.executor.resolver = private
    gateway.upstream.on("GET", f"{PET_URL}/1", lambda r: {"id": 1})
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error and "non-public address" in text(result)
    assert gateway.upstream.requests == []


async def test_header_injection_rejected(gateway: GatewayHarness) -> None:
    from mcp_gateway.tools.executor import ArgumentError, _check_header_value

    with pytest.raises(ArgumentError):
        _check_header_value("x", "a\r\nInjected: yes")


# ------------------------------------------------------------------------------------------- rate limits


async def test_rate_limit_per_user_per_tool(gateway: GatewayHarness) -> None:
    gateway.state.pipeline.cfg.rate_limits.defaults.per_user_per_tool = Rate(requests=2, per_seconds=60)
    gateway.upstream.on("GET", f"{PET_URL}/1", lambda r: {"id": 1})
    async with gateway.mcp(gateway.issuer.mint(user="rl-user", roles=["Pets.Reader"])) as client:
        r1 = await client.call_tool("petstore__get_pet", {"petId": 1})
        r2 = await client.call_tool("petstore__get_pet", {"petId": 1})
        r3 = await client.call_tool("petstore__get_pet", {"petId": 1})
        other_tool = await client.call_tool("petstore__get_inventory", {})
    assert not r1.is_error and not r2.is_error
    assert r3.is_error and text(r3).startswith("Rate limit exceeded, retry after")
    assert not other_tool.is_error or "Rate limit" not in text(other_tool)
    assert [r["decision"] for r in gateway.audit_records()][:3] == ["allow", "allow", "rate_limited"]
    # a different user has their own bucket
    r = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1}, user="someone-else")
    assert not r.is_error


# ------------------------------------------------------------------------------------------- audit hygiene


async def test_secrets_never_appear_in_logs(gateway: GatewayHarness, caplog: pytest.LogCaptureFixture) -> None:
    caplog.set_level(logging.DEBUG)
    gateway.state.pipeline.audit.log_arguments = True
    gateway.upstream.on("GET", f"{PET_URL}/findByStatus", lambda r: httpx.Response(500, text=f"echo {PETSTORE_KEY}"))
    token = gateway.issuer.mint(roles=["Pets.Reader"])
    async with gateway.mcp(token) as client:
        await client.call_tool("petstore__find_pets_by_status", {"status": "available"})
        # arguments containing sensitive keys are redacted
        await client.call_tool("petstore__find_pets_by_tags", {"tags": ["a"], "api_key": "leak-me"})
    from mcp_gateway.audit.logger import JsonFormatter

    fmt = JsonFormatter()
    app_logs = "\n".join(fmt.format(r) for r in caplog.records)
    everything = gateway.audit.getvalue() + app_logs
    assert PETSTORE_KEY not in everything
    assert token not in everything
    assert "leak-me" not in gateway.audit.getvalue()
    rec = gateway.audit_records()[0]
    assert rec["arguments"] == {"status": "available"}


# ------------------------------------------------------------------------------------------- executor edge paths


async def test_connection_error_is_upstream_error(gateway: GatewayHarness) -> None:
    def fail(_: httpx.Request) -> httpx.Response:
        raise httpx.ConnectError("refused")

    gateway.upstream.on("GET", f"{PET_URL}/1", fail)
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error
    assert "connection failed" in text(result)
    assert gateway.audit_records()[-1]["outcome"] == "upstream_error"


async def test_redirect_loop_stops(gateway: GatewayHarness) -> None:
    gateway.upstream.on("GET", f"{PET_URL}/1", lambda r: httpx.Response(302, headers={"location": "/api/v3/pet/1"}))
    result = await call(gateway, ["Pets.Reader"], "petstore__get_pet", {"petId": 1})
    assert result.is_error
    assert "too many redirects" in text(result)
    assert len(gateway.upstream.requests) == 4  # original + 3 redirects


async def test_303_after_post_switches_to_get_without_body(gateway: GatewayHarness) -> None:
    gateway.upstream.on("POST", PET_URL, lambda r: httpx.Response(303, headers={"location": "/api/v3/pet/9"}))
    gateway.upstream.on("GET", f"{PET_URL}/9", lambda r: {"id": 9})
    result = await call(gateway, ["Pets.Admin"], "petstore__add_pet", {"body": {"name": "Rex", "photoUrls": []}})
    assert not result.is_error
    post, get = gateway.upstream.requests
    assert json.loads(post.content) == {"name": "Rex", "photoUrls": []}
    assert post.headers["content-type"] == "application/json"
    assert get.method == "GET"
    assert get.content == b""


async def test_http_scheme_blocked_outside_local_insecure_mode(gateway: GatewayHarness) -> None:
    from mcp_gateway.tools.executor import UpstreamBlocked

    ex = gateway.state.pipeline.executor
    rt = ex.apis["petstore"]
    with pytest.raises(UpstreamBlocked, match="scheme"):
        await ex._check_url(rt, httpx.URL("http://petstore3.swagger.io/api/v3/pet/1"))
    rt.allow_http = True
    await ex._check_url(rt, httpx.URL("http://petstore3.swagger.io/api/v3/pet/1"))


async def test_ip_literal_private_host_blocked(gateway: GatewayHarness) -> None:
    from mcp_gateway.tools.executor import UpstreamBlocked

    ex = gateway.state.pipeline.executor
    rt = ex.apis["petstore"]
    rt.config.upstream.allowed_hosts.append("169.254.169.254")  # cloud metadata endpoint
    with pytest.raises(UpstreamBlocked, match="non-public"):
        await ex._check_url(rt, httpx.URL("https://169.254.169.254/latest"))


async def test_form_body_and_query_params(gateway: GatewayHarness) -> None:
    gateway.upstream.on("POST", f"{PET_URL}/5", lambda r: {"ok": True})
    result = await call(
        gateway, ["Pets.Admin"], "petstore__update_pet_with_form", {"petId": 5, "name": "Max", "status": "sold"}
    )
    assert not result.is_error
    req = gateway.upstream.requests[-1]
    assert req.url.params["name"] == "Max"
    assert req.url.params["status"] == "sold"


async def test_default_query_is_pinned(gateway: GatewayHarness) -> None:
    url = "https://api.worldbank.org/v2/country/BD"
    gateway.upstream.on("GET", url, lambda r: [{"page": 1}, [{"id": "BGD"}]])
    result = await call(gateway, ["Data.Reader"], "worldbank__get_country", {"country_code": "BD"})
    assert not result.is_error
    assert gateway.upstream.requests[-1].url.params["format"] == "json"
    # the pinned parameter is not part of the tool schema, so callers cannot override it
    result = await call(gateway, ["Data.Reader"], "worldbank__get_country", {"country_code": "BD", "format": "xml"})
    assert result.is_error
    assert len(gateway.upstream.requests) == 1
