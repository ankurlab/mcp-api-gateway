"""Smoke test for the edge demo (demo/edge) with the real MCP Python SDK client.

    uv run python devtools/edge_smoke.py --url http://localhost:8787        # wrangler dev
    DEMO_ACCESS_KEY=ankur-... uv run python devtools/edge_smoke.py --url https://mcp.demo.ankurlabs.com

The demo needs an access key: pass --key or set DEMO_ACCESS_KEY (local wrangler dev reads its hash from .dev.vars).

Checks, per persona: tools/list matches the exported policy decisions, an allowed call works, a blocked call
gets "Unknown tool". Then the full OAuth flow the way Claude or VS Code run it: 401 -> resource metadata ->
AS metadata -> dynamic client registration -> authorize (persona picked automatically) -> PKCE token -> tools.
Upstream APIs are real, so a failing upstream shows up as a warning, not a failure.
"""

from __future__ import annotations

import argparse
import asyncio
import json
import os
import sys
from pathlib import Path
from urllib.parse import parse_qs, urlparse

import httpx
import httpx2
from mcp import Client
from mcp.client.auth import AuthorizationCodeResult, OAuthClientProvider
from mcp.client.streamable_http import streamable_http_client
from mcp.shared.auth import OAuthClientInformationFull, OAuthClientMetadata, OAuthToken

BUNDLE = Path(__file__).resolve().parents[1] / "demo" / "edge" / "src" / "bundle.json"
SAMPLE_CALLS = {
    "alice": ("open_meteo__forecast", {"latitude": 23.81, "longitude": 90.41, "current": ["temperature_2m"]}),
    "bob": ("openlibrary__search_books", {"q": "dune", "limit": 2, "fields": "key,title"}),
    "carol": ("petstore__get_inventory", {}),
    "erin": ("pokeapi__get_type", {"id_or_name": "electric"}),
    "admin": ("worldbank__get_country", {"country_code": "JP"}),
}
failures: list[str] = []


def check(ok: bool, msg: str) -> None:
    print(("  ok   " if ok else "  FAIL ") + msg)
    if not ok:
        failures.append(msg)


async def access_gate(base: str, key: str) -> None:
    async with httpx.AsyncClient(timeout=20) as h:
        for body in ({"persona": "alice"}, {"persona": "alice", "key": key + "x"}):
            r = await h.post(f"{base}/api/demo/token", json=body, headers={"Origin": base})
            refused = r.status_code == 401 and r.json().get("error") == "invalid_access_key"
            check(refused, "token refused without a valid key")


async def personas(base: str, bundle: dict, key: str) -> None:  # type: ignore[type-arg]
    for p in bundle["personas"]:
        async with httpx.AsyncClient(timeout=20) as h:
            r = await h.post(f"{base}/api/demo/token", json={"persona": p["id"], "key": key}, headers={"Origin": base})
        r.raise_for_status()
        http = httpx2.AsyncClient(headers={"Authorization": f"Bearer {r.json()['access_token']}"}, timeout=60)
        async with Client(streamable_http_client(f"{base}/mcp", http_client=http)) as client:
            names = sorted(t.name for t in (await client.list_tools()).tools)
            expected = sorted(n for n, d in p["decisions"].items() if d["effect"] == "allow")
            check(names == expected, f"{p['id']}: tools/list returns {len(names)} tools, as exported")
            if p["id"] in SAMPLE_CALLS:
                tool, args = SAMPLE_CALLS[p["id"]]
                res = await client.call_tool(tool, args)
                text = res.content[0].text if res.content else ""
                if res.is_error and "HTTP 5" in text[:12]:
                    print(f"  warn {p['id']}: {tool} upstream error ({text[:40]!r})")
                else:
                    check(not res.is_error, f"{p['id']}: {tool} succeeds")
            res = await client.call_tool("petstore__delete_pet", {"petId": 1})
            check(
                res.is_error and res.content[0].text == "Unknown tool: petstore__delete_pet",
                f"{p['id']}: blocked tool answers like an unknown one",
            )


class MemoryStorage:
    def __init__(self) -> None:
        self.tokens: OAuthToken | None = None
        self.client: OAuthClientInformationFull | None = None

    async def get_tokens(self) -> OAuthToken | None:
        return self.tokens

    async def set_tokens(self, tokens: OAuthToken) -> None:
        self.tokens = tokens

    async def get_client_info(self) -> OAuthClientInformationFull | None:
        return self.client

    async def set_client_info(self, client_info: OAuthClientInformationFull) -> None:
        self.client = client_info


async def oauth(base: str, persona: str, expected: int, key: str) -> None:
    result: dict[str, AuthorizationCodeResult] = {}

    async def redirect_handler(url: str) -> None:
        # What a person does in the browser: open the consent page, pick a persona.
        async with httpx.AsyncClient(timeout=20) as h:
            page = await h.get(url)
            check(page.status_code == 200 and f'value="{persona}"' in page.text, "consent page lists the personas")
            form = dict(parse_qs(urlparse(url).query, keep_blank_values=True))
            data = {k: v[0] for k, v in form.items()} | {"persona": persona}
            bad = await h.post(f"{base}/oauth/authorize", data=data | {"access_key": "not-the-key"})
            check(bad.status_code == 401 and "location" not in bad.headers, "consent refuses a wrong access key")
            r = await h.post(f"{base}/oauth/authorize", data=data | {"access_key": key})
            q = parse_qs(urlparse(r.headers["location"]).query)
            result["code"] = AuthorizationCodeResult(
                code=q["code"][0], state=q.get("state", [None])[0], iss=q.get("iss", [None])[0]
            )

    async def callback_handler() -> AuthorizationCodeResult:
        return result["code"]

    auth = OAuthClientProvider(
        server_url=f"{base}/mcp",
        client_metadata=OAuthClientMetadata(
            client_name="edge-smoke", redirect_uris=["http://127.0.0.1:33418/callback"], scope="mcp.access"
        ),
        storage=MemoryStorage(),
        redirect_handler=redirect_handler,
        callback_handler=callback_handler,
    )
    http = httpx2.AsyncClient(auth=auth, timeout=60)
    async with Client(streamable_http_client(f"{base}/mcp", http_client=http)) as client:
        tools = (await client.list_tools()).tools
        check(len(tools) == expected, f"OAuth flow as {persona}: {len(tools)} tools after DCR + PKCE")


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--url", default="http://localhost:8787")
    ap.add_argument("--key", default=os.environ.get("DEMO_ACCESS_KEY", ""), help="demo access key (or DEMO_ACCESS_KEY)")
    args = ap.parse_args()
    base, key = args.url.rstrip("/"), args.key
    if not key:
        ap.error("an access key is required: --key or DEMO_ACCESS_KEY")
    bundle = json.loads(BUNDLE.read_text())
    print(f"edge smoke test against {base}")
    asyncio.run(access_gate(base, key))
    asyncio.run(personas(base, bundle, key))
    alice = next(p for p in bundle["personas"] if p["id"] == "alice")
    asyncio.run(oauth(base, "alice", sum(d["effect"] == "allow" for d in alice["decisions"].values()), key))
    print(f"\n{'FAILED: ' + str(len(failures)) if failures else 'all checks passed'}")
    return 1 if failures else 0


if __name__ == "__main__":
    sys.exit(main())
