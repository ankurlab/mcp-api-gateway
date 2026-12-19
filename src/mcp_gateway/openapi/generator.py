"""OpenAPI operations -> MCP tool definitions (spec 7.2 / 7.3)."""

from __future__ import annotations

import re
from dataclasses import dataclass, field
from typing import Any

from mcp_gateway.config.models import ApiConfig, ApiKeyAuth, OperationMatcher, OperationOverride
from mcp_gateway.openapi.loader import OpenApiDocument, OpenApiError
from mcp_gateway.openapi.naming import operation_name, tool_name
from mcp_gateway.policy.matchers import name_glob_match, path_glob_match
from mcp_gateway.tools.definition import BodySpec, ParamLocation, ParamSpec, ToolDefinition

HTTP_METHODS = ("get", "put", "post", "delete", "patch", "head", "options", "trace")
DENIED_HEADERS = {"authorization", "cookie", "host", "content-length", "content-type", "transfer-encoding"}
MAX_DESCRIPTION = 1024
PROP_NAME_RE = re.compile(r"[^a-zA-Z0-9_.-]")
DROP_SCHEMA_KEYS = {"xml", "externalDocs", "discriminator", "nullable", "example"}


@dataclass
class GenerationResult:
    tools: list[ToolDefinition] = field(default_factory=list)
    warnings: list[str] = field(default_factory=list)


def is_denied_header(name: str, extra: set[str]) -> bool:
    lower = name.lower()
    return lower in DENIED_HEADERS or lower in extra or lower.startswith("x-forwarded-")


# ------------------------------------------------------------------------------- schema cleaning


def clean_schema(schema: Any, *, is_30: bool, request: bool = True) -> Any:
    """Normalize an OpenAPI schema object into plain JSON Schema (2020-12 flavoured)."""
    if isinstance(schema, list):
        return [clean_schema(s, is_30=is_30, request=request) for s in schema]
    if not isinstance(schema, dict):
        return schema
    out: dict[str, Any] = {}
    for key, value in schema.items():
        if key in DROP_SCHEMA_KEYS or key.startswith("x-"):
            continue
        if key == "properties" and isinstance(value, dict):
            props = {}
            for pname, pschema in value.items():
                if request and isinstance(pschema, dict) and pschema.get("readOnly") is True:
                    continue
                props[pname] = clean_schema(pschema, is_30=is_30, request=request)
            out["properties"] = props
        elif key in ("items", "not", "additionalProperties", "contains", "propertyNames") and isinstance(value, dict):
            out[key] = clean_schema(value, is_30=is_30, request=request)
        elif key in ("allOf", "anyOf", "oneOf", "prefixItems") and isinstance(value, list):
            out[key] = [clean_schema(v, is_30=is_30, request=request) for v in value]
        elif key in ("patternProperties", "$defs", "dependentSchemas") and isinstance(value, dict):
            out[key] = {k: clean_schema(v, is_30=is_30, request=request) for k, v in value.items()}
        elif key == "examples":
            if isinstance(value, list) and value:
                out["examples"] = value[:1]
        else:
            out[key] = value

    if "example" in schema and "examples" not in out:
        out["examples"] = [schema["example"]]

    if "required" in out and "properties" in out and isinstance(out["required"], list):
        out["required"] = [r for r in out["required"] if r in out["properties"]]
        if not out["required"]:
            del out["required"]

    if is_30:
        if schema.get("nullable") is True:
            t = out.get("type")
            if isinstance(t, str):
                out["type"] = [t, "null"]
            if isinstance(out.get("enum"), list) and None not in out["enum"]:
                out["enum"] = [*out["enum"], None]
        for bound, excl in (("minimum", "exclusiveMinimum"), ("maximum", "exclusiveMaximum")):
            if isinstance(out.get(excl), bool):
                if out[excl] and bound in out:
                    out[excl] = out.pop(bound)
                else:
                    del out[excl]
    return out


# ------------------------------------------------------------------------------- matching


def matches(m: OperationMatcher, *, operation_id: str | None, method: str, path: str, tags: list[str]) -> bool:
    if m.operation_id is not None and (operation_id is None or not name_glob_match(m.operation_id, operation_id)):
        return False
    if m.method is not None and m.method != method:
        return False
    if m.path is not None and not path_glob_match(m.path, path):
        return False
    return not (m.tag is not None and m.tag not in tags)


def _selected(api: ApiConfig, *, operation_id: str | None, method: str, path: str, tags: list[str]) -> bool:
    kw: dict[str, Any] = {"operation_id": operation_id, "method": method, "path": path, "tags": tags}
    if api.tools.include is not None and not any(matches(m, **kw) for m in api.tools.include):
        return False
    return not any(matches(m, **kw) for m in api.tools.exclude)


# ------------------------------------------------------------------------------- generation


def _description(op: dict[str, Any], override: OperationOverride | None, method: str, path: str) -> str:
    footer = f"\n\nHTTP: {method} {path}"
    if override and override.description:
        text = override.description
    else:
        parts = [p.strip() for p in (op.get("summary"), op.get("description")) if isinstance(p, str) and p.strip()]
        text = "\n\n".join(dict.fromkeys(parts))  # dedupe identical summary/description
    budget = MAX_DESCRIPTION - len(footer)
    if len(text) > budget:
        text = text[: budget - 1].rstrip() + "…"
    return (text + footer).lstrip()


def _pick_body(content: dict[str, Any]) -> tuple[str, dict[str, Any]] | None:
    for ct, media in content.items():
        base = ct.split(";")[0].strip().lower()
        if base == "application/json" or (base.startswith("application/") and base.endswith("+json")):
            return "application/json", media or {}
    for ct, media in content.items():
        if ct.split(";")[0].strip().lower() == "application/x-www-form-urlencoded":
            return "application/x-www-form-urlencoded", media or {}
    return None


def generate_tools(api: ApiConfig, spec: OpenApiDocument, *, separator: str = "__") -> GenerationResult:
    result = GenerationResult()
    errors: list[str] = []
    seen_names: dict[str, str] = {}
    known_override_keys: set[str] = set()
    extra_denied: set[str] = set()
    if isinstance(api.upstream_auth, ApiKeyAuth) and api.upstream_auth.in_ == "header":
        extra_denied.add(api.upstream_auth.name.lower())
    forward = {h.lower() for h in api.upstream.forward_headers}
    fixed_query = set(api.upstream.default_query)

    for path, raw_item in spec.doc["paths"].items():
        item = spec.resolve(raw_item)
        if not isinstance(item, dict):
            continue
        path_params = item.get("parameters", []) or []
        for method_l in HTTP_METHODS:
            op = item.get(method_l)
            if not isinstance(op, dict):
                continue
            method = method_l.upper()
            op_id = op.get("operationId")
            tags = [t for t in op.get("tags", []) if isinstance(t, str)]
            where = f"{api.id}: {method} {path}"
            override_key = None
            for key in (op_id, f"{method} {path}"):
                if key and key in api.tools.overrides:
                    override_key = key
            if op_id:
                known_override_keys.add(op_id)
            known_override_keys.add(f"{method} {path}")

            if not _selected(api, operation_id=op_id, method=method, path=path, tags=tags):
                continue
            override = api.tools.overrides.get(override_key) if override_key else None

            # merge path-level and operation-level parameters; operation wins on (name, in)
            merged: dict[tuple[str, str], dict[str, Any]] = {}
            for p in [*path_params, *(op.get("parameters", []) or [])]:
                if isinstance(p, dict) and "name" in p and "in" in p:
                    merged[(p["name"], p["in"])] = p

            if any(loc == "cookie" for _, loc in merged):
                result.warnings.append(f"{where}: skipped (cookie parameters are not supported in v1)")
                continue

            body_spec: BodySpec | None = None
            body_schema: dict[str, Any] | None = None
            rb = op.get("requestBody")
            if isinstance(rb, dict) and rb.get("content"):
                picked = _pick_body(rb["content"])
                if picked is None:
                    kinds = ", ".join(rb["content"])
                    result.warnings.append(f"{where}: skipped (unsupported request body content type: {kinds})")
                    continue
                ct, media = picked
                body_spec = BodySpec(content_type=ct, required=bool(rb.get("required")))  # type: ignore[arg-type]
                body_schema = clean_schema(media.get("schema") or {}, is_30=spec.is_30)
                if rb.get("description") and "description" not in body_schema:
                    body_schema["description"] = rb["description"]

            # figure out property names, prefixing with location on clashes
            entries: list[tuple[dict[str, Any], ParamLocation]] = []
            for (pname, loc), p in merged.items():
                if loc == "header" and is_denied_header(pname, extra_denied) and pname.lower() not in forward:
                    continue
                if loc == "query" and pname in fixed_query:
                    continue  # pinned by upstream.default_query
                if loc in ("path", "query", "header"):
                    entries.append((p, loc))  # type: ignore[arg-type]
            base_names = [PROP_NAME_RE.sub("_", p["name"]) for p, _ in entries]
            counts: dict[str, int] = {}
            for (_, loc), n in zip(entries, base_names, strict=True):
                if loc != "header":
                    counts[n] = counts.get(n, 0) + 1
            if body_spec:
                counts["body"] = counts.get("body", 0) + 1

            properties: dict[str, Any] = {}
            required: list[str] = []
            params: list[ParamSpec] = []
            for (p, loc), base in zip(entries, base_names, strict=True):
                if loc == "header":
                    prop = f"header_{base}"
                elif counts.get(base, 0) > 1:
                    prop = f"{loc}_{base}"
                else:
                    prop = base
                schema = p.get("schema")
                if schema is None and isinstance(p.get("content"), dict) and p["content"]:
                    schema = next(iter(p["content"].values())).get("schema")
                pschema = clean_schema(schema or {"type": "string"}, is_30=spec.is_30)
                if p.get("description") and "description" not in pschema:
                    pschema["description"] = p["description"]
                if p.get("deprecated"):
                    pschema["deprecated"] = True
                is_required = loc == "path" or bool(p.get("required"))
                properties[prop] = pschema
                if is_required:
                    required.append(prop)
                style = p.get("style") or ("simple" if loc in ("path", "header") else "form")
                params.append(
                    ParamSpec(
                        prop=prop,
                        wire_name=p["name"],
                        location=loc,
                        required=is_required,
                        style=style,
                        explode=bool(p.get("explode", style == "form")),
                    )
                )
            if body_spec and body_schema is not None:
                properties["body"] = body_schema
                if body_spec.required:
                    required.append("body")

            input_schema: dict[str, Any] = {
                "type": "object",
                "properties": properties,
                "additionalProperties": False,
            }
            if required:
                input_schema["required"] = required

            op_name = operation_name(
                override=override.name if override else None, operation_id=op_id, method=method, path=path
            )
            name = tool_name(api.id, op_name, separator)
            if name in seen_names:
                errors.append(
                    f"{where}: tool name {name!r} collides with {seen_names[name]}; "
                    f"set tools.overrides.{op_id or repr(method + ' ' + path)}.name in api.yaml"
                )
                continue
            seen_names[name] = f"{method} {path}"

            read_only = override.read_only if override and override.read_only is not None else method in ("GET", "HEAD")
            annotations: dict[str, Any] = {
                "readOnlyHint": read_only,
                "idempotentHint": method in ("GET", "PUT", "DELETE", "HEAD"),
                "openWorldHint": True,
            }
            destructive = override.destructive if override and override.destructive is not None else None
            if destructive is None and method == "DELETE":
                destructive = True
            if destructive is not None:
                annotations["destructiveHint"] = destructive

            summary = op.get("summary") if isinstance(op.get("summary"), str) else None
            result.tools.append(
                ToolDefinition(
                    name=name,
                    api_id=api.id,
                    method=method,
                    path_template=path,
                    title=(override.title if override and override.title else summary),
                    description=_description(op, override, method, path),
                    input_schema=input_schema,
                    annotations=annotations,
                    params=params,
                    body=body_spec,
                    operation_id=op_id,
                    summary=summary,
                    tags=tags,
                    read_only=read_only,
                    max_tool_output_chars=override.max_tool_output_chars if override else None,
                    security=op.get("security", spec.doc.get("security", [])) or [],
                )
            )

    unknown = set(api.tools.overrides) - known_override_keys
    for key in sorted(unknown):
        errors.append(f"{api.id}: tools.overrides.{key} does not match any operationId (or 'METHOD /path') in the spec")
    if errors:
        raise OpenApiError("\n".join(errors))
    return result
