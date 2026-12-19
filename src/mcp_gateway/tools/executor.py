"""Build and send the upstream HTTP request for a tool call.

SSRF controls (spec 17.4):
  * the base URL is fixed per API in config; arguments can only fill path/query/header/body slots;
  * path parameters are percent-encoded (including '/'), dot-only values are encoded too, and the final
    path must stay under the base URL path;
  * scheme must be https (http only when `tls_verify: false` and ENV=local);
  * the host must be in `allowed_hosts`, after the URL is built and on every redirect;
  * resolved IPs must be public unless the API sets `allow_private_network: true`;
  * redirects are followed manually (max 3) and only within the allow-list.
"""

from __future__ import annotations

import asyncio
import ipaddress
import json
import socket
import time
from collections.abc import Awaitable, Callable, Mapping
from dataclasses import dataclass, field
from typing import Any, Literal
from urllib.parse import quote

import httpx

from mcp_gateway.config.models import ApiConfig, GatewayConfig
from mcp_gateway.secrets.base import SecretProvider
from mcp_gateway.tools.definition import ParamSpec, ToolDefinition
from mcp_gateway.upstream_auth import OutgoingAuth, UpstreamAuth, build_upstream_auth

MAX_REDIRECTS = 3
RESPONSE_HEADER_ALLOWLIST = ("content-type", "x-request-id", "retry-after")
Outcome = Literal["success", "upstream_error", "timeout", "error"]
Resolver = Callable[[str, int], Awaitable[list[str]]]


class ArgumentError(ValueError):
    pass


class UpstreamBlocked(Exception):
    pass


@dataclass
class ExecResult:
    outcome: Outcome
    status: int | None = None
    content_type: str | None = None
    body: bytes = b""
    total_bytes: int | None = None
    truncated: bool = False
    upstream_ms: int = 0
    request_bytes: int = 0
    error: str | None = None
    headers: dict[str, str] = field(default_factory=dict)


async def default_resolver(host: str, port: int) -> list[str]:
    infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
    return [str(i[4][0]) for i in infos]


def _scalar(v: Any) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if isinstance(v, (dict, list)):
        return json.dumps(v, separators=(",", ":"))
    return str(v)


def _check_header_value(name: str, value: str) -> str:
    if "\r" in value or "\n" in value or "\x00" in value:
        raise ArgumentError(f"header {name!r} contains a forbidden control character")
    return value


def serialize_query(p: ParamSpec, value: Any) -> list[tuple[str, str]]:
    if value is None:
        return []
    if isinstance(value, list):
        if p.explode and p.style == "form":
            return [(p.wire_name, _scalar(v)) for v in value]
        sep = {"spaceDelimited": " ", "pipeDelimited": "|"}.get(p.style, ",")
        return [(p.wire_name, sep.join(_scalar(v) for v in value))]
    if isinstance(value, dict):
        if p.style == "deepObject":
            return [(f"{p.wire_name}[{k}]", _scalar(v)) for k, v in value.items()]
        if p.explode:
            return [(str(k), _scalar(v)) for k, v in value.items()]
        return [(p.wire_name, ",".join(f"{k},{_scalar(v)}" for k, v in value.items()))]
    return [(p.wire_name, _scalar(value))]


def encode_path_value(value: Any) -> str:
    raw = ",".join(_scalar(v) for v in value) if isinstance(value, list) else _scalar(value)
    if raw == "":
        raise ArgumentError("path parameters must not be empty")
    encoded = quote(raw, safe="")
    if set(raw) == {"."}:  # '.' and '..' would be normalised away as dot-segments
        encoded = encoded.replace(".", "%2E")
    return encoded


@dataclass
class ApiRuntime:
    config: ApiConfig
    client: httpx.AsyncClient
    auth: UpstreamAuth
    semaphore: asyncio.Semaphore
    timeout: float
    allow_http: bool


class Executor:
    def __init__(
        self,
        gateway: GatewayConfig,
        apis: Mapping[str, ApiConfig],
        secrets: SecretProvider,
        *,
        env: str,
        transport: httpx.AsyncBaseTransport | None = None,
        resolver: Resolver | None = None,
    ):
        self.limits = gateway.limits
        self.resolver = resolver or default_resolver
        self.apis: dict[str, ApiRuntime] = {}
        for api in apis.values():
            timeout = api.upstream.timeout_seconds or gateway.limits.upstream_timeout_seconds
            self.apis[api.id] = ApiRuntime(
                config=api,
                client=httpx.AsyncClient(
                    follow_redirects=False,
                    verify=api.upstream.tls_verify,
                    timeout=httpx.Timeout(timeout),
                    transport=transport,
                    headers={"User-Agent": "mcp-gateway"},
                ),
                auth=build_upstream_auth(api.upstream_auth, secrets, transport),
                semaphore=asyncio.Semaphore(
                    api.upstream.max_concurrency or gateway.rate_limits.max_concurrency_per_api
                ),
                timeout=timeout,
                allow_http=(not api.upstream.tls_verify) and env == "local",
            )

    async def close(self) -> None:
        for rt in self.apis.values():
            await rt.client.aclose()
            await rt.auth.close()

    # ------------------------------------------------------------------ request building

    def build(
        self, tool: ToolDefinition, args: Mapping[str, Any], incoming_headers: Mapping[str, str]
    ) -> tuple[str, str, list[tuple[str, str]], dict[str, str], dict[str, Any]]:
        rt = self.apis[tool.api_id]
        path = tool.path_template
        query: list[tuple[str, str]] = list(rt.config.upstream.default_query.items())
        headers: dict[str, str] = dict(rt.config.upstream.default_headers)
        for p in tool.params:
            if p.prop not in args:
                if p.required:
                    raise ArgumentError(f"missing required argument {p.prop!r}")
                continue
            value = args[p.prop]
            if p.location == "path":
                path = path.replace("{" + p.wire_name + "}", encode_path_value(value))
            elif p.location == "query":
                query.extend(serialize_query(p, value))
            elif p.location == "header" and value is not None:
                headers[p.wire_name] = _check_header_value(p.wire_name, _scalar(value))
        lowered = {k.lower(): v for k, v in incoming_headers.items()}
        for h in rt.config.upstream.forward_headers:
            if h.lower() in lowered:
                headers[h] = _check_header_value(h, lowered[h.lower()])

        body_kwargs: dict[str, Any] = {}
        if tool.body is not None and "body" in args:
            if tool.body.content_type == "application/json":
                body_kwargs["content"] = json.dumps(args["body"]).encode()
                headers["Content-Type"] = "application/json"
            else:
                if not isinstance(args["body"], dict):
                    raise ArgumentError("form body must be an object")
                body_kwargs["data"] = {k: _scalar(v) for k, v in args["body"].items()}
        url = rt.config.upstream.base_url + path
        return tool.method, url, query, headers, body_kwargs

    async def _check_url(self, rt: ApiRuntime, url: httpx.URL) -> None:
        if url.scheme != "https" and not (url.scheme == "http" and rt.allow_http):
            raise UpstreamBlocked(f"scheme {url.scheme!r} is not allowed")
        host = url.host
        if host not in rt.config.upstream.allowed_hosts:
            raise UpstreamBlocked(f"host {host!r} is not in allowed_hosts")
        if rt.config.upstream.allow_private_network:
            return
        try:
            ips = (
                [host]
                if _is_ip(host)
                else await self.resolver(host, url.port or (443 if url.scheme == "https" else 80))
            )
        except OSError as e:
            raise UpstreamBlocked(f"cannot resolve {host!r}") from e
        for ip in ips:
            addr = ipaddress.ip_address(ip.split("%")[0])
            if not addr.is_global:
                raise UpstreamBlocked(
                    f"host {host!r} resolves to a non-public address; set allow_private_network for internal APIs"
                )

    # ------------------------------------------------------------------ execution

    async def execute(
        self, tool: ToolDefinition, args: Mapping[str, Any], incoming_headers: Mapping[str, str] | None = None
    ) -> ExecResult:
        rt = self.apis[tool.api_id]
        method, url_str, query, headers, body_kwargs = self.build(tool, args, incoming_headers or {})
        auth = OutgoingAuth(headers={}, query=list(query))
        await rt.auth.apply(auth)
        headers.update(auth.headers)
        url = httpx.URL(url_str, params=auth.query) if auth.query else httpx.URL(url_str)
        base_path = httpx.URL(rt.config.upstream.base_url).path.rstrip("/")
        if not url.path.startswith(base_path):
            raise UpstreamBlocked("resolved path escapes the API base path")
        request_bytes = len(body_kwargs.get("content", b""))

        start = time.monotonic()
        try:
            async with rt.semaphore, asyncio.timeout(rt.timeout):
                return await self._send(rt, method, url, headers, body_kwargs, request_bytes, start)
        except (TimeoutError, httpx.TimeoutException):
            return ExecResult(
                "timeout",
                error=f"upstream request timed out after {rt.timeout:g}s",
                upstream_ms=_ms(start),
                request_bytes=request_bytes,
            )
        except UpstreamBlocked as e:
            return ExecResult("error", error=f"blocked: {e}", upstream_ms=_ms(start), request_bytes=request_bytes)
        except httpx.HTTPError as e:
            return ExecResult(
                "upstream_error",
                error=f"upstream connection failed ({type(e).__name__})",
                upstream_ms=_ms(start),
                request_bytes=request_bytes,
            )

    async def _send(
        self,
        rt: ApiRuntime,
        method: str,
        url: httpx.URL,
        headers: dict[str, str],
        body_kwargs: dict[str, Any],
        request_bytes: int,
        start: float,
    ) -> ExecResult:
        cap = self.limits.max_response_bytes
        for _ in range(MAX_REDIRECTS + 1):
            await self._check_url(rt, url)
            req = rt.client.build_request(method, url, headers=headers, **body_kwargs)
            resp = await rt.client.send(req, stream=True)
            try:
                if resp.is_redirect and "location" in resp.headers:
                    url = resp.url.join(resp.headers["location"])
                    if resp.status_code == 303 or (resp.status_code in (301, 302) and method == "POST"):
                        method, body_kwargs = "GET", {}
                        headers.pop("Content-Type", None)
                    continue
                buf = bytearray()
                truncated = False
                async for chunk in resp.aiter_bytes():  # decoded; the cap also bounds decompression
                    room = cap - len(buf)
                    if len(chunk) > room:
                        buf.extend(chunk[:room])
                        truncated = True
                        break
                    buf.extend(chunk)
                total = (
                    int(resp.headers["content-length"]) if resp.headers.get("content-length", "").isdigit() else None
                )
                if not truncated:
                    total = len(buf)
                return ExecResult(
                    "success" if resp.status_code < 400 else "upstream_error",
                    status=resp.status_code,
                    content_type=resp.headers.get("content-type"),
                    body=bytes(buf),
                    total_bytes=total,
                    truncated=truncated,
                    upstream_ms=_ms(start),
                    request_bytes=request_bytes,
                    headers={k: resp.headers[k] for k in RESPONSE_HEADER_ALLOWLIST if k in resp.headers},
                )
            finally:
                await resp.aclose()
        return ExecResult("error", error="too many redirects", upstream_ms=_ms(start), request_bytes=request_bytes)


def _ms(start: float) -> int:
    return int((time.monotonic() - start) * 1000)


def _is_ip(host: str) -> bool:
    try:
        ipaddress.ip_address(host.split("%")[0])
    except ValueError:
        return False
    return True
