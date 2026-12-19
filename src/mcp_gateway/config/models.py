"""Pydantic models for every YAML config file (spec section 6).

These models are the single source of truth: they validate config at startup and generate
the JSON Schemas in `schemas/` (`mcp-gateway gen-schemas`).
"""

from __future__ import annotations

import re
from typing import Annotated, Any, Literal
from urllib.parse import urlparse

from pydantic import AfterValidator, BaseModel, ConfigDict, Field, field_validator, model_validator

SECRET_PREFIX = "secret://"  # noqa: S105 - URI scheme, not a secret
SECRET_NAME_RE = re.compile(r"^[a-zA-Z0-9-]{1,127}$")
API_ID_RE = re.compile(r"^[a-z0-9-]{2,32}$")


def _check_secret_ref(value: str) -> str:
    if not value.startswith(SECRET_PREFIX):
        raise ValueError(
            "this field holds a secret and must be a reference like 'secret://my-secret-name', never a literal value"
        )
    name = value[len(SECRET_PREFIX) :]
    if not SECRET_NAME_RE.match(name):
        raise ValueError(f"invalid secret name {name!r}: must match [a-zA-Z0-9-]{{1,127}}")
    return value


SecretRef = Annotated[
    str,
    AfterValidator(_check_secret_ref),
    Field(json_schema_extra={"pattern": r"^secret://[a-zA-Z0-9-]{1,127}$"}),
]


def secret_name(ref: str) -> str:
    return ref[len(SECRET_PREFIX) :]


class StrictModel(BaseModel):
    model_config = ConfigDict(extra="forbid", populate_by_name=True)


# --------------------------------------------------------------------------- gateway.yaml


class Rate(StrictModel):
    requests: int = Field(gt=0)
    per_seconds: float = Field(gt=0)


class GatewaySection(StrictModel):
    name: str = "MCP Gateway"
    public_base_url: str
    mcp_path: str = "/mcp"
    allowed_origins: list[str] = Field(default_factory=list)
    tool_name_separator: str = "__"
    access_request_text: str = "Ask your administrator to assign you an app role for this gateway."
    access_request_url: str | None = None
    docs_url: str | None = None
    # App roles that may open the read-only policy explorer at /admin.
    admin_roles: list[str] = Field(default_factory=lambda: ["Gateway.Admin"])

    @field_validator("public_base_url")
    @classmethod
    def _base_url(cls, v: str) -> str:
        p = urlparse(v)
        if p.scheme not in ("http", "https") or not p.netloc:
            raise ValueError("public_base_url must be an absolute http(s) URL")
        return v.rstrip("/")

    @field_validator("mcp_path")
    @classmethod
    def _mcp_path(cls, v: str) -> str:
        if not v.startswith("/") or v.endswith("/") or len(v) < 2:
            raise ValueError("mcp_path must start with '/' and not end with '/'")
        return v


class EntraAuth(StrictModel):
    tenant_id: str
    client_id: str
    audiences: list[str] = Field(default_factory=list)
    required_scopes: list[str] = Field(default_factory=lambda: ["mcp.access"])
    allow_app_tokens: bool = False
    authority_host: str = "https://login.microsoftonline.com"

    @model_validator(mode="after")
    def _default_audiences(self) -> EntraAuth:
        if not self.audiences:
            self.audiences = [f"api://{self.client_id}", self.client_id]
        return self


class ClaimsMap(StrictModel):
    user_id: str = "sub"
    name: str = "name"
    username: str = "preferred_username"
    roles: str = "roles"
    groups: str = "groups"
    tenant: str | None = None


class GenericOidcAuth(StrictModel):
    issuer: str
    audiences: list[str]
    required_scopes: list[str] = Field(default_factory=lambda: ["mcp.access"])
    claims: ClaimsMap = Field(default_factory=ClaimsMap)
    allow_app_tokens: bool = False
    # Where to fetch discovery from, if not `<issuer>/.well-known/openid-configuration`
    # (e.g. inside docker-compose the issuer's public URL is not reachable from the container).
    discovery_url: str | None = None
    jwks_uri: str | None = None


class WebLogin(StrictModel):
    enabled: bool = True
    client_id: str
    client_secret: SecretRef | None = None
    session_secret: SecretRef
    session_ttl_minutes: int = Field(default=480, gt=0, le=24 * 60)
    scopes: list[str] = Field(default_factory=lambda: ["openid", "profile", "email"])


class AuthConfig(StrictModel):
    provider: Literal["entra", "generic_oidc"]
    entra: EntraAuth | None = None
    generic_oidc: GenericOidcAuth | None = None
    web_login: WebLogin | None = None

    @model_validator(mode="after")
    def _provider_section(self) -> AuthConfig:
        if getattr(self, self.provider) is None:
            raise ValueError(f"auth.provider is {self.provider!r} but auth.{self.provider} is not configured")
        return self


class SecretsConfig(StrictModel):
    provider: Literal["keyvault", "env"] = "keyvault"
    keyvault_uri: str | None = None
    cache_ttl_seconds: int = Field(default=300, ge=0)

    @model_validator(mode="after")
    def _kv(self) -> SecretsConfig:
        if self.provider == "keyvault" and not self.keyvault_uri:
            raise ValueError("secrets.keyvault_uri is required when secrets.provider is 'keyvault'")
        return self


class RateLimitDefaults(StrictModel):
    per_user: Rate = Field(default_factory=lambda: Rate(requests=120, per_seconds=60))
    per_user_per_tool: Rate = Field(default_factory=lambda: Rate(requests=30, per_seconds=60))


class RateLimitsConfig(StrictModel):
    backend: Literal["memory", "redis"] = "memory"
    redis_url: SecretRef | None = None
    fail_mode: Literal["open", "closed"] = "open"
    defaults: RateLimitDefaults = Field(default_factory=RateLimitDefaults)
    max_concurrency_per_api: int = Field(default=20, gt=0)

    @model_validator(mode="after")
    def _redis(self) -> RateLimitsConfig:
        if self.backend == "redis" and not self.redis_url:
            raise ValueError("rate_limits.redis_url is required when rate_limits.backend is 'redis'")
        return self


class LimitsConfig(StrictModel):
    upstream_timeout_seconds: float = Field(default=30, gt=0)
    max_response_bytes: int = Field(default=1_048_576, gt=0)
    max_tool_output_chars: int = Field(default=100_000, gt=0)
    max_request_body_bytes: int = Field(default=262_144, gt=0)


class OtelConfig(StrictModel):
    enabled: bool = False
    connection_string: SecretRef | None = None


class AuditConfig(StrictModel):
    log_arguments: bool = False
    redact_keys: list[str] = Field(
        default_factory=lambda: ["password", "token", "secret", "authorization", "api_key", "apikey"]
    )
    otel: OtelConfig = Field(default_factory=OtelConfig)


class GatewayConfig(StrictModel):
    gateway: GatewaySection
    auth: AuthConfig
    secrets: SecretsConfig = Field(default_factory=SecretsConfig)
    rate_limits: RateLimitsConfig = Field(default_factory=RateLimitsConfig)
    limits: LimitsConfig = Field(default_factory=LimitsConfig)
    audit: AuditConfig = Field(default_factory=AuditConfig)
    policies_file: str = "policies.yaml"
    apis_dir: str = "apis"


# --------------------------------------------------------------------------- api.yaml


class OpenApiSource(StrictModel):
    source: str  # vendored file, relative to the API folder
    url: str | None = None  # upstream location; only `mcp-gateway fetch-specs` downloads it (build time)
    sha256: str | None = Field(default=None, pattern=r"^[a-fA-F0-9]{64}$")

    @field_validator("url")
    @classmethod
    def _https(cls, v: str | None) -> str | None:
        if v is not None and not v.startswith("https://"):
            raise ValueError("openapi.url must be an https URL")
        return v


class UpstreamConfig(StrictModel):
    base_url: str
    allowed_hosts: list[str] = Field(default_factory=list)
    timeout_seconds: float | None = Field(default=None, gt=0)
    default_headers: dict[str, str] = Field(default_factory=dict)
    # Fixed query parameters added to every request (e.g. `format: json`, `api-version: 2024-01-01`).
    # Operation parameters with the same name are removed from the tool schema, so callers cannot override them.
    default_query: dict[str, str] = Field(default_factory=dict)
    forward_headers: list[str] = Field(default_factory=list)
    tls_verify: bool = True
    allow_private_network: bool = False
    max_concurrency: int | None = Field(default=None, gt=0)

    @model_validator(mode="after")
    def _hosts(self) -> UpstreamConfig:
        p = urlparse(self.base_url)
        if p.scheme not in ("http", "https") or not p.hostname:
            raise ValueError("upstream.base_url must be an absolute http(s) URL")
        if not self.allowed_hosts:
            self.allowed_hosts = [p.hostname]
        elif p.hostname not in self.allowed_hosts:
            raise ValueError(f"upstream.allowed_hosts must include the base_url host {p.hostname!r}")
        self.base_url = self.base_url.rstrip("/")
        for name, value in self.default_headers.items():
            if "\r" in value or "\n" in value or "\r" in name or "\n" in name:
                raise ValueError("default_headers must not contain CR/LF")
        return self


class NoneAuth(StrictModel):
    type: Literal["none"]


class ApiKeyAuth(StrictModel):
    type: Literal["api_key"]
    in_: Literal["header", "query"] = Field(alias="in")
    name: str
    value: SecretRef


class BearerAuth(StrictModel):
    type: Literal["bearer"]
    token: SecretRef


class BasicAuth(StrictModel):
    type: Literal["basic"]
    username: str
    password: SecretRef


class OAuth2ClientCredentialsAuth(StrictModel):
    type: Literal["oauth2_client_credentials"]
    token_url: str
    client_id: str
    client_secret: SecretRef
    scopes: list[str] = Field(default_factory=list)
    audience: str | None = None


class AzureManagedIdentityAuth(StrictModel):
    type: Literal["azure_managed_identity"]
    scope: str
    client_id: str | None = None


UpstreamAuthConfig = Annotated[
    NoneAuth | ApiKeyAuth | BearerAuth | BasicAuth | OAuth2ClientCredentialsAuth | AzureManagedIdentityAuth,
    Field(discriminator="type"),
]


class OperationMatcher(StrictModel):
    operation_id: str | None = None
    method: str | None = None
    path: str | None = None
    tag: str | None = None

    @model_validator(mode="after")
    def _non_empty(self) -> OperationMatcher:
        if not any((self.operation_id, self.method, self.path, self.tag)):
            raise ValueError("a matcher needs at least one of operation_id, method, path, tag")
        if self.method:
            self.method = self.method.upper()
        return self


class OperationOverride(StrictModel):
    name: str | None = Field(default=None, pattern=r"^[a-zA-Z0-9_-]{1,64}$")
    title: str | None = None
    description: str | None = None
    read_only: bool | None = None
    destructive: bool | None = None
    max_tool_output_chars: int | None = Field(default=None, gt=0)


class ToolsSelection(StrictModel):
    include: list[OperationMatcher] | None = None
    exclude: list[OperationMatcher] = Field(default_factory=list)
    overrides: dict[str, OperationOverride] = Field(default_factory=dict)


class ApiRateLimits(StrictModel):
    per_user: Rate | None = None
    per_user_per_tool: Rate | None = None


class ApiConfig(StrictModel):
    id: str
    display_name: str
    description: str = ""
    enabled: bool = True
    openapi: OpenApiSource
    upstream: UpstreamConfig
    upstream_auth: UpstreamAuthConfig = Field(default_factory=lambda: NoneAuth(type="none"))
    tools: ToolsSelection = Field(default_factory=ToolsSelection)
    rate_limits: ApiRateLimits = Field(default_factory=ApiRateLimits)

    @field_validator("id")
    @classmethod
    def _id(cls, v: str) -> str:
        if not API_ID_RE.match(v):
            raise ValueError("api id must match [a-z0-9-]{2,32}")
        return v


# --------------------------------------------------------------------------- policies.yaml


class PrincipalGroup(StrictModel):
    roles: list[str] = Field(default_factory=list)
    groups: list[str] = Field(default_factory=list)
    users: list[str] = Field(default_factory=list)

    @model_validator(mode="after")
    def _non_empty(self) -> PrincipalGroup:
        if not (self.roles or self.groups or self.users):
            raise ValueError("a principal group needs at least one of roles, groups, users")
        return self


class EndpointPattern(StrictModel):
    method: str = "*"
    path: str = "/**"

    @field_validator("method")
    @classmethod
    def _upper(cls, v: str) -> str:
        return v.upper()


class PolicyRule(StrictModel):
    id: str = Field(pattern=r"^[A-Za-z0-9_.-]{1,64}$")
    description: str = ""
    principals: list[str] = Field(min_length=1)
    effect: Literal["allow", "deny"]
    api: str
    tools: list[str] | None = None
    endpoints: list[EndpointPattern] | None = None


class PolicyConfig(StrictModel):
    version: Literal[1]
    default: Literal["deny"]
    strict: bool = True
    principals: dict[str, PrincipalGroup] = Field(default_factory=dict)
    rules: list[PolicyRule] = Field(default_factory=list)

    @model_validator(mode="after")
    def _unique_ids(self) -> PolicyConfig:
        seen: set[str] = set()
        for r in self.rules:
            if r.id in seen:
                raise ValueError(f"duplicate rule id {r.id!r}")
            seen.add(r.id)
        if "*" in self.principals:
            raise ValueError("'*' is reserved (matches any authenticated principal)")
        return self


def json_schemas() -> dict[str, dict[str, Any]]:
    return {
        "gateway.schema.json": GatewayConfig.model_json_schema(by_alias=True),
        "api.schema.json": ApiConfig.model_json_schema(by_alias=True),
        "policies.schema.json": PolicyConfig.model_json_schema(by_alias=True),
    }
