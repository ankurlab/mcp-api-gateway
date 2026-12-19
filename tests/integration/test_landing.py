"""Landing page: OIDC login with PKCE, session cookie, CSRF logout, CSP (spec 3.3, 14)."""

from __future__ import annotations

import re
from urllib.parse import parse_qs, urlparse

from tests.conftest import GatewayHarness


async def login(gw: GatewayHarness, c: object) -> None:
    r = await c.get("/auth/login")  # type: ignore[attr-defined]
    assert r.status_code == 302
    q = parse_qs(urlparse(r.headers["location"]).query)
    assert q["code_challenge_method"] == ["S256"] and q["code_challenge"][0]
    assert q["redirect_uri"] == ["https://gw.test/auth/callback"]
    gw.issuer.nonces["code-1"] = q["nonce"][0]
    r = await c.get("/auth/callback", params={"code": "code-1", "state": q["state"][0]})  # type: ignore[attr-defined]
    assert r.status_code == 303, r.text


async def test_signed_out_page(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        r = await c.get("/")
    assert r.status_code == 200
    assert 'href="/auth/login"' in r.text
    assert "Sign in with Microsoft" not in r.text  # local config uses generic OIDC; Entra shows that label
    assert "default-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["strict-transport-security"].startswith("max-age=")
    assert r.headers["x-frame-options"] == "DENY"


async def test_login_flow_shows_only_permitted_endpoints(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        await login(gateway, c)
        cookie_name = gateway.state.web.session_cookie
        assert cookie_name.startswith("__Host-")
        page = await c.get("/")
        me = (await c.get("/api/me")).json()
    assert page.status_code == 200 and "Welcome, Bob" in page.text
    assert "petstore__get_pet" in page.text and "petstore__add_pet" not in page.text
    assert "open_meteo__forecast" not in page.text
    assert me["user"]["roles"] == ["Pets.Reader"]
    tools = {t["name"] for api in me["apis"] for t in api["tools"]}
    # exactly what the policy engine grants (same engine as /mcp)
    from mcp_gateway.auth.principal import Principal

    expected = set(gateway.state.policy.allowed_tool_names(Principal(user_id="x", roles=("Pets.Reader",))))
    assert tools == expected
    assert me["connect"]["mcp_url"] == "https://gw.test/mcp"


async def test_session_cookie_flags(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        r = await c.get("/auth/login")
        q = parse_qs(urlparse(r.headers["location"]).query)
        gateway.issuer.nonces["code-2"] = q["nonce"][0]
        r = await c.get("/auth/callback", params={"code": "code-2", "state": q["state"][0]})
    cookies = [v for k, v in r.headers.multi_items() if k == "set-cookie"]
    session = next(v for v in cookies if v.startswith("__Host-mcpgw_session="))
    flags = session.lower()
    assert "httponly" in flags and "secure" in flags and "samesite=lax" in flags and "path=/" in flags


async def test_callback_rejects_wrong_state(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        await c.get("/auth/login")
        r = await c.get("/auth/callback", params={"code": "c", "state": "forged"})
    assert r.status_code == 400


async def test_logout_requires_csrf_token(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        await login(gateway, c)
        page = await c.get("/")
        csrf = re.search(r'name="csrf" value="([^"]+)"', page.text).group(1)  # type: ignore[union-attr]
        assert (await c.post("/auth/logout", data={"csrf": "wrong"})).status_code == 403
        assert (await c.get("/api/me")).status_code == 200
        r = await c.post("/auth/logout", data={"csrf": csrf})
        assert r.status_code == 303
        c.cookies.clear()
        assert (await c.get("/api/me")).status_code == 401


async def test_api_me_requires_session(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        assert (await c.get("/api/me")).status_code == 401
        c.cookies.set(gateway.state.web.session_cookie, "garbage")
        assert (await c.get("/api/me")).status_code == 401


async def test_landing_shows_access_summary_and_rules(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        await login(gateway, c)
        page = (await c.get("/")).text
    assert '4</span><span class="stat-label">tools you can call' in page
    assert "via pets-read" in page  # why the user has access
    assert 'href="/admin"' not in page  # no admin link for non-admins


async def test_callback_error_page_escapes_input(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        r = await c.get("/auth/callback", params={"error": "<script>alert(1)</script>"})
    assert r.status_code == 400
    assert "<script>alert(1)</script>" not in r.text
    assert "Sign-in failed" in r.text


async def test_admin_requires_sign_in(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        r = await c.get("/admin")
    assert r.status_code == 302
    assert r.headers["location"] == "/auth/login"


async def test_admin_forbidden_for_non_admins(gateway: GatewayHarness) -> None:
    async with gateway.http() as c:
        await login(gateway, c)
        r = await c.get("/admin")
    assert r.status_code == 403
    assert "Admins only" in r.text


async def test_admin_policy_explorer(gateway: GatewayHarness) -> None:
    gateway.issuer.login_user = "admin"
    gateway.issuer.login_roles = ["Gateway.Admin"]
    async with gateway.http() as c:
        await login(gateway, c)
        assert 'href="/admin"' in (await c.get("/")).text
        overview = await c.get("/admin")
        result = await c.get("/admin", params={"roles_pick": "Pets.Reader", "roles": "Custom.Role"})
    assert overview.status_code == 200
    assert 'id="rule-no-deletes-ever"' in overview.text
    assert "tools allowed" not in overview.text  # nothing probed yet
    assert result.status_code == 200
    assert "4 of 26 tools allowed" in result.text
    assert 'value="Custom.Role"' in result.text  # unknown roles stay in the free-text box
    # the explorer uses the same engine as /mcp
    from mcp_gateway.auth.principal import Principal

    expected = gateway.state.policy.allowed_tool_names(Principal(user_id="x", roles=("Pets.Reader", "Custom.Role")))
    assert len(expected) == 4
