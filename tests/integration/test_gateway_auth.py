"""Authentication behaviour of /mcp (spec 5.1, 16)."""

from __future__ import annotations

import pytest

from tests.conftest import GATEWAY_URL, GatewayHarness

INIT = {
    "jsonrpc": "2.0",
    "id": 1,
    "method": "initialize",
    "params": {"protocolVersion": "2025-06-18", "capabilities": {}, "clientInfo": {"name": "t", "version": "1"}},
}
HEADERS = {"Content-Type": "application/json", "Accept": "application/json, text/event-stream"}
META_URL = f"{GATEWAY_URL}/.well-known/oauth-protected-resource/mcp"


async def post(gw: GatewayHarness, token: str | None = None, **extra: str) -> object:
    headers = dict(HEADERS, **extra)
    if token:
        headers["Authorization"] = f"Bearer {token}"
    async with gw.http() as c:
        return await c.post("/mcp", json=INIT, headers=headers)


async def test_missing_token_returns_401_with_resource_metadata(gateway: GatewayHarness) -> None:
    r = await post(gateway)
    assert r.status_code == 401
    www = r.headers["www-authenticate"]
    assert www.startswith("Bearer ")
    assert f'resource_metadata="{META_URL}"' in www
    assert "error=" not in www  # no token presented -> no error code (RFC 6750 3.1)


@pytest.mark.parametrize("path", ["/.well-known/oauth-protected-resource", "/.well-known/oauth-protected-resource/mcp"])
async def test_protected_resource_metadata(gateway: GatewayHarness, path: str) -> None:
    async with gateway.http() as c:
        r = await c.get(path)
    assert r.status_code == 200
    body = r.json()
    assert body["resource"] == f"{GATEWAY_URL}/mcp"
    assert body["authorization_servers"] == ["https://issuer.test"]
    assert body["bearer_methods_supported"] == ["header"]
    assert body["scopes_supported"] == ["mcp.access"]
    assert r.headers["access-control-allow-origin"] == "*"


async def test_valid_token_accepted(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(roles=["Weather.Reader"]))
    assert r.status_code == 200
    assert r.json()["result"]["serverInfo"]["name"] == "Contoso MCP Gateway"


@pytest.mark.parametrize(
    ("kwargs", "reason"),
    [
        ({"aud": "https://graph.microsoft.com"}, "audience"),
        ({"iss": "https://evil.test"}, "issuer"),
        ({"exp_in": -3600}, "expired"),
        ({"alg": "none"}, "algorithm"),
        ({"alg": "HS256"}, "algorithm"),
        ({"kid": "unknown-kid"}, "signing key"),
    ],
)
async def test_invalid_tokens_rejected(gateway: GatewayHarness, kwargs: dict[str, object], reason: str) -> None:
    r = await post(gateway, gateway.issuer.mint(**kwargs))  # type: ignore[arg-type]
    assert r.status_code == 401
    www = r.headers["www-authenticate"]
    assert 'error="invalid_token"' in www
    assert reason in www
    assert "resource_metadata=" in www


async def test_expired_within_leeway_is_accepted(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(exp_in=-30))
    assert r.status_code == 200


async def test_token_signed_by_other_key_rejected(gateway: GatewayHarness) -> None:
    from tests.conftest import FakeIssuer

    other = FakeIssuer()  # same kid, different key
    r = await post(gateway, other.mint())
    assert r.status_code == 401


async def test_missing_scope_returns_403_insufficient_scope(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(scope="openid profile"))
    assert r.status_code == 403
    www = r.headers["www-authenticate"]
    assert 'error="insufficient_scope"' in www
    assert 'scope="mcp.access"' in www


async def test_non_bearer_scheme_rejected(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        r = await c.post("/mcp", json=INIT, headers={**HEADERS, "Authorization": "Basic dXNlcjpwYXNz"})
    assert r.status_code == 401


async def test_token_in_query_string_rejected(gateway: GatewayHarness) -> None:
    token = gateway.issuer.mint(roles=["Weather.Reader"])
    async with gateway.http() as c:
        r = await c.post(f"/mcp?access_token={token}", json=INIT, headers=HEADERS)
    assert r.status_code == 400


async def test_disallowed_origin_rejected(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(), Origin="https://evil.example")
    assert r.status_code == 403


async def test_allowed_origin_gets_cors_headers(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(), Origin="http://localhost:6274")
    assert r.status_code == 200
    assert r.headers["access-control-allow-origin"] == "http://localhost:6274"
    async with gateway.http() as c:
        pre = await c.options(
            "/mcp", headers={"Origin": "http://localhost:6274", "Access-Control-Request-Method": "POST"}
        )
    assert pre.status_code == 204


async def test_same_origin_as_public_url_allowed(gateway: GatewayHarness) -> None:
    r = await post(gateway, gateway.issuer.mint(), Origin=GATEWAY_URL)
    assert r.status_code == 200


async def test_session_cookie_is_not_accepted_on_mcp(gateway: GatewayHarness) -> None:
    web = gateway.state.web
    async with gateway.http() as c:
        c.cookies.set(web.session_cookie, "anything")
        r = await c.post("/mcp", json=INIT, headers=HEADERS)
    assert r.status_code == 401


async def test_unknown_kid_triggers_jwks_refetch(gateway: GatewayHarness) -> None:
    from cryptography.hazmat.primitives.asymmetric import rsa

    # rotate the issuer's key: the gateway must refetch JWKS for the new kid
    gateway.issuer.key = rsa.generate_private_key(public_exponent=65537, key_size=2048)
    gateway.issuer.kid = "rotated-key"
    gateway.state.verifier._fetched_at = 0  # pretend the min refresh interval has passed
    r = await post(gateway, gateway.issuer.mint())
    assert r.status_code == 200


async def test_healthz_and_readyz(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        assert (await c.get("/healthz")).status_code == 200
        r = await c.get("/readyz")
    assert r.status_code == 200
    assert r.json()["tools"] == 26
