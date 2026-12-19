"""`mcp-gateway` CLI: validate | tools | explain | fetch-specs | gen-schemas | export-demo | serve."""

from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
from typing import Annotated

import httpx
import typer

from mcp_gateway.auth.principal import Principal
from mcp_gateway.config.loader import ConfigError, LoadedConfig, interpolate, load_config, read_yaml
from mcp_gateway.config.models import ApiConfig, json_schemas
from mcp_gateway.policy.engine import PolicyEngine
from mcp_gateway.tools.registry import ToolRegistry, build_registry

app = typer.Typer(help="MCP Gateway: OpenAPI-driven, policy-enforced remote MCP server.", no_args_is_help=True)

ConfigDir = Annotated[Path, typer.Option("--config-dir", "-c", envvar="CONFIG_DIR", help="Config directory")]
Env = Annotated[str, typer.Option("--env", envvar="ENV", help="Overlay to apply (gateway.<env>.yaml)")]
AllowMissing = Annotated[
    bool, typer.Option("--allow-missing-env", help="Treat unset ${VARS} as placeholders (CI validation)")
]


def _load(
    config_dir: Path, env: str, allow_missing: bool
) -> tuple[LoadedConfig, ToolRegistry, PolicyEngine, list[str]]:
    try:
        cfg = load_config(config_dir, env=env, allow_missing_env=allow_missing)
        registry, warnings = build_registry(cfg)
        policy = PolicyEngine.compile(cfg.policies, registry)
    except ConfigError as e:
        typer.secho(str(e), fg=typer.colors.RED, err=True)
        raise typer.Exit(1) from e
    return cfg, registry, policy, [*warnings, *policy.warnings]


@app.command()
def validate(
    config_dir: ConfigDir = Path("config"), env: Env = "local", allow_missing_env: AllowMissing = False
) -> None:
    """Load all config, build the tool registry and compile policies. Non-zero exit on any error."""
    cfg, registry, _, warnings = _load(config_dir, env, allow_missing_env)
    for w in warnings:
        typer.secho(f"warning: {w}", fg=typer.colors.YELLOW, err=True)
    typer.secho(
        f"OK: {len(cfg.apis)} APIs, {len(registry)} tools, {len(cfg.policies.rules)} policy rules (env={env})",
        fg=typer.colors.GREEN,
    )


@app.command()
def tools(
    config_dir: ConfigDir = Path("config"),
    env: Env = "local",
    allow_missing_env: AllowMissing = True,
    api: Annotated[str | None, typer.Option("--api", help="Only this API")] = None,
    as_json: Annotated[bool, typer.Option("--json", help="Full tool definitions as JSON")] = False,
) -> None:
    """Print the generated tools."""
    _, registry, _, _ = _load(config_dir, env, allow_missing_env)
    selected = [t for t in registry if api is None or t.definition.api_id == api]
    if as_json:
        typer.echo(json.dumps([t.to_mcp().model_dump(by_alias=True, exclude_none=True) for t in selected], indent=2))
        return
    for t in selected:
        d = t.definition
        first_line = d.description.splitlines()[0] if d.description else ""
        typer.echo(f"{d.name:44} {d.method:7} {d.path_template:32} {first_line[:60]}")


@app.command()
def explain(
    roles: Annotated[str, typer.Option("--roles", help="Comma separated app roles")] = "",
    groups: Annotated[str, typer.Option("--groups", help="Comma separated group object IDs")] = "",
    user: Annotated[str, typer.Option("--user", help="User object ID (oid)")] = "cli-user",
    tool: Annotated[str | None, typer.Option("--tool", help="Explain a single tool")] = None,
    config_dir: ConfigDir = Path("config"),
    env: Env = "local",
    allow_missing_env: AllowMissing = True,
) -> None:
    """Show what a principal can access and why."""
    _, registry, policy, _ = _load(config_dir, env, allow_missing_env)
    principal = Principal(
        user_id=user,
        roles=tuple(r for r in roles.split(",") if r),
        groups=tuple(g for g in groups.split(",") if g),
    )
    names = [tool] if tool else registry.names()
    for name in names:
        d = policy.evaluate(principal, name)
        reg = registry.get(name)
        what = f"{reg.definition.method} {reg.definition.path_template}" if reg else "(unknown tool)"
        color = typer.colors.GREEN if d.allowed else typer.colors.RED
        rules = ",".join(d.matched_rule_ids) or "-"
        typer.secho(f"{d.effect.upper():5} {name:44} {what:38} rules={rules}  {d.reason}", fg=color)


@app.command("fetch-specs")
def fetch_specs(
    config_dir: ConfigDir = Path("config"),
    api: Annotated[str | None, typer.Option("--api")] = None,
) -> None:
    """Download `openapi.url` for each API, verify the optional sha256 and vendor it as `openapi.source`."""
    apis_dir = config_dir / "apis"
    failed = False
    for d in sorted(p for p in apis_dir.iterdir() if p.is_dir()):
        problems: list[str] = []
        raw = interpolate(read_yaml(d / "api.yaml"), source=str(d), allow_missing=True, problems=problems)
        cfg = ApiConfig.model_validate(raw)
        if (api and cfg.id != api) or not cfg.openapi.url:
            continue
        r = httpx.get(cfg.openapi.url, timeout=30, follow_redirects=True)
        r.raise_for_status()
        digest = hashlib.sha256(r.content).hexdigest()
        if cfg.openapi.sha256 and digest != cfg.openapi.sha256.lower():
            typer.secho(f"{cfg.id}: sha256 mismatch (got {digest})", fg=typer.colors.RED, err=True)
            failed = True
            continue
        target = (d / cfg.openapi.source).resolve()
        if not target.is_relative_to(d.resolve()):
            typer.secho(f"{cfg.id}: openapi.source must stay inside the API folder", fg=typer.colors.RED, err=True)
            failed = True
            continue
        target.write_bytes(r.content)
        typer.echo(f"{cfg.id}: wrote {target} (sha256 {digest})")
    if failed:
        raise typer.Exit(1)


@app.command("gen-schemas")
def gen_schemas(
    out_dir: Annotated[Path, typer.Option("--out-dir")] = Path("schemas"),
    check: Annotated[bool, typer.Option("--check", help="Fail if files are out of date")] = False,
) -> None:
    """Write JSON Schemas for gateway.yaml, api.yaml and policies.yaml from the Pydantic models."""
    out_dir.mkdir(parents=True, exist_ok=True)
    stale = []
    for name, schema in json_schemas().items():
        text = json.dumps(schema, indent=2, sort_keys=True) + "\n"
        path = out_dir / name
        if check:
            if not path.exists() or path.read_text() != text:
                stale.append(str(path))
        else:
            path.write_text(text)
            typer.echo(f"wrote {path}")
    if stale:
        typer.secho(f"out of date: {', '.join(stale)} (run `make gen-schemas`)", fg=typer.colors.RED, err=True)
        raise typer.Exit(1)


@app.command("export-demo")
def export_demo(
    config_dir: ConfigDir = Path("config"),
    personas: Annotated[Path, typer.Option("--personas", help="Demo personas file")] = Path("demo/personas.yaml"),
    out: Annotated[Path, typer.Option("--out", help="Bundle to write")] = Path("demo/edge/src/bundle.json"),
    check: Annotated[bool, typer.Option("--check", help="Fail if the bundle is out of date")] = False,
) -> None:
    """Compile tools and per-persona policy decisions into the edge demo bundle (see demo/edge/README.md)."""
    from mcp_gateway.demo.export import build_bundle, load_demo_config, render_bundle

    try:
        text = render_bundle(build_bundle(config_dir, load_demo_config(personas)))
    except ConfigError as e:
        typer.secho(str(e), fg=typer.colors.RED, err=True)
        raise typer.Exit(1) from e
    if check:
        if not out.exists() or out.read_text() != text:
            typer.secho(f"out of date: {out} (run `make demo-export`)", fg=typer.colors.RED, err=True)
            raise typer.Exit(1)
        typer.echo(f"{out} is up to date")
        return
    out.parent.mkdir(parents=True, exist_ok=True)
    out.write_text(text)
    typer.echo(f"wrote {out} ({len(text) // 1024} KiB)")


@app.command()
def serve(
    host: Annotated[str, typer.Option()] = "127.0.0.1",
    port: Annotated[int, typer.Option(envvar="PORT")] = 8000,
    reload: Annotated[bool, typer.Option()] = False,
) -> None:
    """Run the gateway with uvicorn (single worker; scale with replicas)."""
    import uvicorn

    os.environ.setdefault("ENV", "local")
    uvicorn.run(
        "mcp_gateway.main:create_app",
        factory=True,
        host=host,
        port=port,
        reload=reload,
        proxy_headers=True,
        forwarded_allow_ips="*",
        access_log=False,
    )


if __name__ == "__main__":  # pragma: no cover
    app()
