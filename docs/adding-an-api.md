# Adding an API

Adding an API takes no Python changes: a folder, a config file, a vendored OpenAPI spec and policy rules.

## 1. Create the folder

```
config/apis/<api_id>/
  api.yaml
  openapi.yaml | openapi.json
```

`api_id` is lowercase `[a-z0-9-]{2,32}` and **must equal the folder name**. It prefixes every tool name
(hyphens become underscores): `my-api` → `my_api__<operation>`.

## 2. Write `api.yaml`

Your editor validates this file against `schemas/api.schema.json` (the `yaml-language-server` comment does that).

```yaml
# yaml-language-server: $schema=../../../schemas/api.schema.json
id: hr-directory
display_name: "HR Directory"
description: "Look up employees and org charts."   # shown on the landing page
enabled: true

openapi:
  source: "openapi.yaml"                 # vendored file, relative to this folder
  url: "https://hr.example.com/openapi"  # optional: `mcp-gateway fetch-specs` downloads it to `source`
  sha256: "<pin>"                        # optional: fetch-specs fails on mismatch

upstream:
  base_url: "https://hr.example.com/api/v2"   # REQUIRED; spec servers[] are ignored
  allowed_hosts: ["hr.example.com"]           # default: base_url host. Redirects stay inside this list.
  timeout_seconds: 20
  default_headers: { Accept: application/json }
  default_query: {}                           # fixed query params, e.g. { api-version: "2024-01-01" }; removed from tool schemas
  forward_headers: []                         # client HTTP headers to forward (allow-list)
  allow_private_network: false                # true for internal APIs behind a VNet
  max_concurrency: 20                         # concurrent upstream requests (default: gateway setting)

upstream_auth:                                # gateway-held service credential (see below)
  type: oauth2_client_credentials
  token_url: "https://login.microsoftonline.com/<tenant>/oauth2/v2.0/token"
  client_id: "<app id>"
  client_secret: "secret://hr-directory-client-secret"
  scopes: ["api://hr-directory/.default"]

tools:
  include:                                    # omit to include every operation
    - tag: employees
    - operation_id: "get*"
    - { method: GET, path: "/orgchart/**" }
  exclude:                                    # always wins over include
    - path: "/admin/**"
  overrides:                                  # keyed by operationId (or "METHOD /path")
    getEmployeeById:
      name: get_employee                      # -> hr_directory__get_employee
      description: "Fetch one employee by employee number."
      read_only: true
      max_tool_output_chars: 20000

rate_limits:
  per_user: { requests: 60, per_seconds: 60 }
  per_user_per_tool: { requests: 20, per_seconds: 60 }
```

Matcher fields: `operation_id` (exact or glob), `method`, `path` (a glob on the path template, where `*` is one
segment and `**` is any number of segments) and `tag`. All fields given in one matcher must match.

### Upstream auth types

| type | fields |
|---|---|
| `none` | |
| `api_key` | `in: header\|query`, `name`, `value: secret://...` |
| `bearer` | `token: secret://...` |
| `basic` | `username`, `password: secret://...` |
| `oauth2_client_credentials` | `token_url`, `client_id`, `client_secret: secret://...`, `scopes`, `audience?` |
| `azure_managed_identity` | `scope` (e.g. `https://management.azure.com/.default`), `client_id?` |

These are all **service credentials**: the upstream sees the gateway, not the end user. Per-user authorization
happens in the gateway's policy engine, so give the credential the least privilege the exposed tools need,
and prefer read-only credentials.

Secret values never go in the repo. Set them in Key Vault:
`az keyvault secret set --vault-name <kv> --name hr-directory-client-secret --value ...`.
Locally, set `SECRET_HR_DIRECTORY_CLIENT_SECRET` in `.env`.

## 3. Check the generated tools

```bash
uv run mcp-gateway validate
uv run mcp-gateway tools --api hr-directory          # names, methods, paths
uv run mcp-gateway tools --api hr-directory --json   # full MCP definitions
```

What is skipped (with a warning) in v1: operations with cookie parameters, and request bodies that are not
JSON or form-encoded (e.g. multipart uploads). Tool name collisions are errors; fix them with
`overrides.<operationId>.name`.

## 4. Grant access

Add rules to `config/policies.yaml` (see [policies.md](policies.md)) and table-driven cases to
`tests/policy_cases/`. Then:

```bash
make validate test
uv run mcp-gateway explain --roles HR.Reader
```

Open a PR. CODEOWNERS requires a security review for policy changes. After merge, the image is rebuilt with the
new config baked in and deployed (config changes are image changes, so they leave an audit trail).

## 5. Add the app role in Entra

If you introduced a new role, add it to the `app_roles` Terraform variable (with a **fixed UUID**) and assign
users or groups to it.
