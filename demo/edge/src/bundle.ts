// Typed view of bundle.json, which `mcp-gateway export-demo` generates from the real Python config.
// Never edit bundle.json by hand: the Python test suite fails if it drifts from config/.
import raw from "./bundle.json";

export interface Rate { requests: number; per_seconds: number }
export interface ParamSpec {
  prop: string; wire_name: string; location: "path" | "query" | "header";
  required: boolean; style: string; explode: boolean;
}
export interface ToolDef {
  name: string; title?: string; description?: string;
  inputSchema: Record<string, unknown>; annotations?: Record<string, unknown>;
  "x-gateway": {
    api: string; method: string; path: string; params: ParamSpec[];
    body: { content_type: "application/json" | "application/x-www-form-urlencoded"; required: boolean } | null;
    read_only: boolean; max_tool_output_chars: number | null;
  };
}
export interface ApiDef {
  display_name: string; description: string; base_url: string; allowed_hosts: string[];
  default_headers: Record<string, string>; default_query: Record<string, string>;
  timeout_seconds: number; rate_limits: { per_user?: Rate; per_user_per_tool?: Rate };
  upstream_auth: "none" | "dropped";
}
export interface Decision { effect: "allow" | "deny"; rules: string[]; reason: string }
export interface Persona {
  id: string; name: string; title: string; roles: string[]; groups: string[]; blurb: string;
  decisions: Record<string, Decision>;
}
export interface Bundle {
  version: number; title: string;
  gateway: {
    mcp_path: string; tool_name_separator: string;
    limits: { upstream_timeout_seconds: number; max_response_bytes: number; max_tool_output_chars: number; max_request_body_bytes: number };
    rate_limits: { per_user: Rate; per_user_per_tool: Rate };
  };
  apis: Record<string, ApiDef>;
  tools: ToolDef[];
  personas: Persona[];
  policy: Record<string, unknown>;
}

export const bundle = raw as unknown as Bundle;
export const toolsByName = new Map(bundle.tools.map((t) => [t.name, t]));
export const personasById = new Map(bundle.personas.map((p) => [p.id, p]));

/** Policy lookup. Unknown tool and unknown persona both deny (default deny). */
export function decide(personaId: string, tool: string): Decision {
  return personasById.get(personaId)?.decisions[tool] ?? { effect: "deny", rules: [], reason: "unknown tool" };
}

/** The MCP-visible part of a tool (no gateway internals). */
export function mcpTool(t: ToolDef): Record<string, unknown> {
  const out: Record<string, unknown> = { name: t.name, inputSchema: t.inputSchema };
  if (t.title) out.title = t.title;
  if (t.description) out.description = t.description;
  if (t.annotations) out.annotations = t.annotations;
  return out;
}
