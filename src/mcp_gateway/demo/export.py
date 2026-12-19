"""Build the edge demo bundle (demo/edge/src/bundle.json).

The Python gateway stays the source of truth: this module loads the real config, generates tools with the real
OpenAPI generator, and evaluates the real policy engine for every persona x tool. The TypeScript Worker in
demo/edge only looks up the precomputed decisions; it never re-implements policy semantics.

Safety checks (the bundle is public):
  * no secrets: an API whose upstream_auth is not `none` is refused unless listed in `drop_upstream_auth`,
    in which case its credential is dropped entirely (only for public sandboxes that ignore it);
  * public https upstreams only (no `allow_private_network`, no `tls_verify: false`);
  * output is deterministic (sorted keys, no timestamps) so CI can check the committed bundle is current.
"""

from __future__ import annotations

import json
from pathlib import Path
from typing import Any

import yaml
from pydantic import BaseModel, ConfigDict, Field

from mcp_gateway.auth.principal import Principal
from mcp_gateway.config.loader import ConfigError, load_config
from mcp_gateway.policy.engine import PolicyEngine
from mcp_gateway.tools.registry import build_registry

BUNDLE_VERSION = 1


class Persona(BaseModel):
    model_config = ConfigDict(extra="forbid")
    id: str = Field(pattern=r"^[a-z][a-z0-9-]{0,31}$")
    name: str
    title: str
    roles: list[str] = Field(default_factory=list)
    groups: list[str] = Field(default_factory=list)
    blurb: str = ""


class DemoConfig(BaseModel):
    model_config = ConfigDict(extra="forbid")
    title: str = "MCP Gateway"
    drop_upstream_auth: list[str] = Field(default_factory=list)
    personas: list[Persona] = Field(min_length=1)


def load_demo_config(path: Path) -> DemoConfig:
    try:
        return DemoConfig.model_validate(yaml.safe_load(path.read_text()) or {})
    except (OSError, ValueError) as e:
        raise ConfigError([f"{path}: {e}"]) from e


def build_bundle(config_dir: Path, demo: DemoConfig, *, env: str = "demo") -> dict[str, Any]:
    cfg = load_config(config_dir, env=env, allow_missing_env=True)
    registry, _ = build_registry(cfg)
    policy = PolicyEngine.compile(cfg.policies, registry)

    problems: list[str] = []
    ids = [p.id for p in demo.personas]
    if len(set(ids)) != len(ids):
        problems.append("personas: duplicate persona id")
    known_roles = {r for g in cfg.policies.principals.values() for r in g.roles}
    for p in demo.personas:
        problems += [f"personas.{p.id}: role {r!r} is not used by any policy" for r in p.roles if r not in known_roles]
    unknown_drop = set(demo.drop_upstream_auth) - set(registry.apis)
    problems += [f"drop_upstream_auth: unknown api {a!r}" for a in sorted(unknown_drop)]

    apis: dict[str, Any] = {}
    for api in registry.apis.values():
        up = api.upstream
        if api.upstream_auth.type != "none" and api.id not in demo.drop_upstream_auth:
            problems.append(
                f"{api.id}: upstream_auth {api.upstream_auth.type!r} cannot be exported to the public demo "
                "(list it in drop_upstream_auth only if the upstream works without the credential)"
            )
        if not up.base_url.startswith("https://") or not up.tls_verify or up.allow_private_network:
            problems.append(f"{api.id}: the demo only supports public https upstreams")
        rl = api.rate_limits
        apis[api.id] = {
            "display_name": api.display_name,
            "description": api.description,
            "base_url": up.base_url,
            "allowed_hosts": up.allowed_hosts,
            "default_headers": up.default_headers,
            "default_query": up.default_query,
            "timeout_seconds": up.timeout_seconds or cfg.gateway.limits.upstream_timeout_seconds,
            "rate_limits": rl.model_dump(exclude_none=True),
            "upstream_auth": "dropped" if api.id in demo.drop_upstream_auth else "none",
        }
    if problems:
        raise ConfigError(problems)

    tools = []
    for t in registry:
        d = t.definition
        mcp = t.to_mcp().model_dump(by_alias=True, exclude_none=True, mode="json")
        tools.append(
            {
                **mcp,
                "x-gateway": {
                    "api": d.api_id,
                    "method": d.method,
                    "path": d.path_template,
                    "params": [p.__dict__ for p in d.params],
                    "body": d.body.__dict__ if d.body else None,
                    "read_only": d.read_only,
                    "max_tool_output_chars": d.max_tool_output_chars,
                },
            }
        )

    personas = []
    for p in demo.personas:
        principal = Principal(user_id=f"demo-{p.id}", roles=tuple(p.roles), groups=tuple(p.groups))
        decisions = {}
        for name in registry.names():
            dec = policy.evaluate(principal, name)
            decisions[name] = {"effect": dec.effect, "rules": list(dec.matched_rule_ids), "reason": dec.reason}
        personas.append({**p.model_dump(), "decisions": decisions})

    limits = cfg.gateway.limits
    return {
        "version": BUNDLE_VERSION,
        "title": demo.title,
        "gateway": {
            "mcp_path": cfg.gateway.gateway.mcp_path,
            "tool_name_separator": cfg.gateway.gateway.tool_name_separator,
            "limits": limits.model_dump(),
            "rate_limits": cfg.gateway.rate_limits.defaults.model_dump(exclude_none=True),
        },
        "apis": apis,
        "tools": tools,
        "personas": personas,
        "policy": cfg.policies.model_dump(mode="json", exclude_none=True),
    }


def render_bundle(bundle: dict[str, Any]) -> str:
    return json.dumps(bundle, indent=1, sort_keys=True, ensure_ascii=False) + "\n"
