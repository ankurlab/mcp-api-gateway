// tools/list and tools/call, mirroring ToolPipeline in src/mcp_gateway/mcp_server.py and shape_response in
// src/mcp_gateway/tools/response.py. Policy decisions come precomputed from the real Python engine (bundle.json).
import { bundle, decide, mcpTool, toolsByName, type Persona } from "./bundle";
import { ArgumentError, UpstreamBlocked, execute, type ExecResult } from "./executor";
import { RateLimiter, type Bucket } from "./ratelimit";
import { allow, type GuardEnv } from "./guard";
import { validate } from "./schema";

export interface Caller { sub: string; persona: Persona; clientId?: string; ip?: string; env?: GuardEnv }
export interface TraceStep { step: string; ok: boolean; detail: string; ms?: number }
export interface CallResult {
  content: { type: "text"; text: string }[];
  isError: boolean;
  structuredContent?: Record<string, unknown>;
  _meta?: Record<string, unknown>;
}

export const limiter = new RateLimiter();

export function listTools(persona: Persona): Record<string, unknown>[] {
  return bundle.tools.filter((t) => decide(persona.id, t.name).effect === "allow").map(mcpTool);
}

const dec = new TextDecoder();
const isJson = (ct: string) => { const b = ct.split(";")[0]!.trim().toLowerCase(); return b === "application/json" || b.endsWith("+json"); };
const isText = (ct: string) => { const b = ct.split(";")[0]!.trim().toLowerCase(); return b.startsWith("text/") || b === "application/xml" || b === "application/javascript" || b.endsWith("+xml"); };
const cut = (t: string, n: number): [string, boolean] => (t.length <= n ? [t, false] : [`${t.slice(0, n)}\n[truncated: output exceeded ${n} characters]`, true]);

function textResult(text: string, isError: boolean, meta?: Record<string, unknown>): CallResult {
  return { content: [{ type: "text", text }], isError, ...(meta ? { _meta: meta } : {}) };
}

export function shapeResponse(r: ExecResult, maxChars: number): CallResult & { truncatedChars: boolean } {
  const meta = r.status !== null ? { upstream: { status: r.status, ...r.headers } } : undefined;
  if (r.outcome === "timeout" || r.outcome === "error" || r.status === null) {
    return { ...textResult(`Upstream request failed: ${r.error ?? "unknown error"}`, true, meta), truncatedChars: false };
  }
  const ct = r.contentType ?? "";
  let structured: Record<string, unknown> | undefined;
  let text: string;
  if (r.status === 204) text = "OK (204 No Content)";
  else if (isJson(ct) && !r.truncated) {
    const raw = dec.decode(r.body);
    try {
      const parsed = JSON.parse(raw);
      text = JSON.stringify(parsed, null, 2);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed) && r.status < 400) structured = parsed;
    } catch { text = raw; }
  } else if (isJson(ct) || isText(ct) || r.body.byteLength === 0) text = dec.decode(r.body);
  else text = `Binary response (${ct || "unknown content-type"}, ${r.totalBytes ?? r.body.byteLength} bytes) not shown.`;
  if (r.truncated) text += `\n[truncated: ${r.totalBytes ?? `more than ${r.body.byteLength}`} bytes total]`;
  if (r.status >= 400) {
    const [t] = cut(`HTTP ${r.status}: ${text}`, Math.min(maxChars, 4000));
    return { ...textResult(t, true, meta), truncatedChars: false };
  }
  const [t, wasCut] = cut(text, maxChars);
  return {
    content: [{ type: "text", text: t }], isError: false, ...(meta ? { _meta: meta } : {}),
    ...(!wasCut && structured ? { structuredContent: structured } : {}), truncatedChars: wasCut,
  };
}

function buckets(caller: Caller, toolName: string, apiId: string): Bucket[] {
  const d = bundle.gateway.rate_limits;
  const api = bundle.apis[apiId]!.rate_limits;
  const out: Bucket[] = [{ key: `user:${caller.sub}`, rate: d.per_user }];
  if (api.per_user) out.push({ key: `user:${caller.sub}:api:${apiId}`, rate: api.per_user });
  out.push({ key: `user:${caller.sub}:tool:${toolName}`, rate: api.per_user_per_tool ?? d.per_user_per_tool });
  return out;
}

function audit(record: Record<string, unknown>): void {
  // Workers Logs. Never includes arguments, tokens or upstream URLs (same rule as the Python audit logger).
  console.log(JSON.stringify({ event: "tool_call", ts: new Date().toISOString(), ...record }));
}

export async function callTool(
  caller: Caller, name: string, args: Record<string, unknown>, fetchImpl: typeof fetch = fetch,
): Promise<CallResult> {
  const start = Date.now();
  const tool = toolsByName.get(name);
  const d = decide(caller.persona.id, name);
  const trace: TraceStep[] = [{ step: "auth", ok: true, detail: `token valid · ${caller.persona.name} (${caller.persona.roles.join(", ") || "no roles"})` }];
  const record: Record<string, unknown> = {
    user: { sub: caller.sub, persona: caller.persona.id, roles: caller.persona.roles }, client_id: caller.clientId ?? null,
    tool: name.slice(0, 128), api: tool?.["x-gateway"].api ?? null,
    http: tool ? { method: tool["x-gateway"].method, path_template: tool["x-gateway"].path } : null,
  };
  const finish = (result: CallResult, fields: Record<string, unknown>, withTrace = true): CallResult => {
    audit({ ...record, ...fields, latency_ms: { total: Date.now() - start, ...(fields.latency_ms as object) } });
    if (withTrace) result._meta = { ...result._meta, "gateway/trace": trace };
    return result;
  };

  if (!tool || d.effect !== "allow") {
    // Same answer for forbidden and nonexistent tools, and no trace: the reason only goes to the audit log.
    return finish(textResult(`Unknown tool: ${name}`, true), { decision: tool ? "deny" : "not_found", matched_rules: d.rules, outcome: "error" }, false);
  }
  const g = tool["x-gateway"];
  record.matched_rules = d.rules;
  trace.push({ step: "policy", ok: true, detail: `allow · rule ${d.rules.join(", ")}` });

  const rl = limiter.acquire(buckets(caller, name, g.api));
  if (!rl.allowed) {
    trace.push({ step: "rate_limit", ok: false, detail: `limit reached, retry in ${rl.retryAfter}s` });
    return finish(textResult(`Rate limit exceeded, retry after ${rl.retryAfter}s`, true, { retryAfterSeconds: rl.retryAfter }), { decision: "rate_limited", outcome: "error" });
  }
  // Demo guard rails: tokens are free to mint, so also limit per IP and globally (edge-wide).
  const env = caller.env ?? {};
  if (!(await allow(env, "tools", caller.ip ?? "unknown")) || !(await allow(env, "upstream", "global"))) {
    trace.push({ step: "rate_limit", ok: false, detail: "demo traffic limit reached, retry in a minute" });
    return finish(textResult("Rate limit exceeded, retry after 60s", true, { retryAfterSeconds: 60 }), { decision: "rate_limited", outcome: "error" });
  }
  trace.push({ step: "rate_limit", ok: true, detail: `${rl.remaining} calls left in this window` });

  const problems = validate(tool.inputSchema, args);
  if (problems.length) {
    trace.push({ step: "schema", ok: false, detail: problems[0]! });
    return finish(textResult(`Invalid arguments: ${problems.join("; ")}`, true), { decision: "invalid_args", outcome: "error" });
  }
  trace.push({ step: "schema", ok: true, detail: "arguments match the input schema" });

  let r: ExecResult;
  try {
    r = await execute(tool, bundle.apis[g.api]!, args, bundle.gateway.limits.max_response_bytes, fetchImpl);
  } catch (e) {
    if (e instanceof ArgumentError) {
      trace.push({ step: "schema", ok: false, detail: e.message });
      return finish(textResult(`Invalid arguments: ${e.message}`, true), { decision: "invalid_args", outcome: "error" });
    }
    if (e instanceof UpstreamBlocked) {
      trace.push({ step: "ssrf_guard", ok: false, detail: e.message });
      return finish(textResult(`Upstream request blocked: ${e.message}`, true), { decision: "allow", outcome: "error" });
    }
    throw e;
  }
  trace.push({ step: "ssrf_guard", ok: true, detail: `https · ${r.host} is allow-listed${r.redirects ? ` · ${r.redirects} redirect(s) re-checked` : ""}` });
  trace.push({
    step: "upstream", ok: r.outcome === "success",
    detail: r.status !== null ? `${g.method} ${r.host}${new URL(bundle.apis[g.api]!.base_url).pathname.replace(/\/$/, "")}${g.path} → ${r.status}` : r.error ?? "failed", ms: r.upstreamMs,
  });
  const maxChars = g.max_tool_output_chars ?? bundle.gateway.limits.max_tool_output_chars;
  const { truncatedChars, ...shaped } = shapeResponse(r, maxChars);
  const chars = shaped.content[0]!.text.length;
  trace.push({
    step: "shape", ok: !shaped.isError,
    detail: `${(r.body.byteLength / 1024).toFixed(1)} kB → ${chars.toLocaleString("en-US")} chars${truncatedChars || r.truncated ? ` (capped at ${maxChars.toLocaleString("en-US")})` : ""}`,
  });
  return finish(shaped, {
    decision: "allow", outcome: r.outcome, upstream_status: r.status,
    latency_ms: { upstream: r.upstreamMs }, bytes: { request: r.requestBytes, response: r.body.byteLength, truncated: r.truncated },
  });
}
