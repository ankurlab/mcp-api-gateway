// Build and send the upstream request for a tool call. Mirrors src/mcp_gateway/tools/executor.py:
//  * the base URL is fixed per API; arguments only fill path/query/header/body slots;
//  * path params are percent-encoded (including '/'), dot-only values too, and the path must stay under the base;
//  * https only; host must be in allowed_hosts after the URL is built and on every redirect (max 3, manual);
//  * response bodies are capped at max_response_bytes; only a few response headers are kept.
// Private-network checks: Workers egress only to the public internet, so there is no DNS/IP check here.
import type { ApiDef, ParamSpec, ToolDef } from "./bundle";

export class ArgumentError extends Error {}
export class UpstreamBlocked extends Error {}

const MAX_REDIRECTS = 3;
const RESPONSE_HEADER_ALLOWLIST = ["content-type", "x-request-id", "retry-after"];

export interface ExecResult {
  outcome: "success" | "upstream_error" | "timeout" | "error";
  status: number | null;
  contentType: string | null;
  body: Uint8Array;
  totalBytes: number | null;
  truncated: boolean;
  upstreamMs: number;
  requestBytes: number;
  error?: string;
  headers: Record<string, string>;
  host?: string;
  redirects: number;
}

function scalar(v: unknown): string {
  if (typeof v === "boolean") return v ? "true" : "false";
  if (v !== null && typeof v === "object") return JSON.stringify(v);
  return String(v);
}

/** Python's quote(raw, safe=""): only unreserved characters stay literal. */
export function encodePathValue(value: unknown): string {
  const raw = Array.isArray(value) ? value.map(scalar).join(",") : scalar(value);
  if (raw === "") throw new ArgumentError("path parameters must not be empty");
  // WHATWG URL (Workers, fetch) treats "%2E%2E" as a dot segment and normalises it away, unlike httpx, so
  // percent-encoding dots is not enough here: refuse dot segments outright.
  if (raw === "." || raw === "..") throw new ArgumentError("path parameters must not be '.' or '..'");
  return encodeURIComponent(raw).replace(/[!'()*]/g, (c) => "%" + c.charCodeAt(0).toString(16).toUpperCase());
}

export function serializeQuery(p: ParamSpec, value: unknown): [string, string][] {
  if (value === null || value === undefined) return [];
  if (Array.isArray(value)) {
    if (p.explode && p.style === "form") return value.map((v) => [p.wire_name, scalar(v)]);
    const sep = p.style === "spaceDelimited" ? " " : p.style === "pipeDelimited" ? "|" : ",";
    return [[p.wire_name, value.map(scalar).join(sep)]];
  }
  if (typeof value === "object") {
    const entries = Object.entries(value as Record<string, unknown>);
    if (p.style === "deepObject") return entries.map(([k, v]) => [`${p.wire_name}[${k}]`, scalar(v)]);
    if (p.explode) return entries.map(([k, v]) => [k, scalar(v)]);
    return [[p.wire_name, entries.map(([k, v]) => `${k},${scalar(v)}`).join(",")]];
  }
  return [[p.wire_name, scalar(value)]];
}

function checkHeader(name: string, value: string): string {
  if (/[\r\n\0]/.test(value)) throw new ArgumentError(`header '${name}' contains a forbidden control character`);
  return value;
}

export interface BuiltRequest { method: string; url: URL; headers: Record<string, string>; body?: string }

export function buildRequest(tool: ToolDef, api: ApiDef, args: Record<string, unknown>): BuiltRequest {
  const g = tool["x-gateway"];
  let path = g.path;
  const query: [string, string][] = Object.entries(api.default_query);
  const headers: Record<string, string> = { ...api.default_headers, "User-Agent": "mcp-gateway-demo" };
  for (const p of g.params) {
    if (!(p.prop in args)) {
      if (p.required) throw new ArgumentError(`missing required argument '${p.prop}'`);
      continue;
    }
    const value = args[p.prop];
    if (p.location === "path") path = path.replace(`{${p.wire_name}}`, encodePathValue(value));
    else if (p.location === "query") query.push(...serializeQuery(p, value));
    else if (p.location === "header" && value !== null) headers[p.wire_name] = checkHeader(p.wire_name, scalar(value));
  }
  let body: string | undefined;
  if (g.body && "body" in args) {
    if (g.body.content_type === "application/json") {
      body = JSON.stringify(args.body);
      headers["Content-Type"] = "application/json";
    } else {
      if (typeof args.body !== "object" || args.body === null || Array.isArray(args.body)) throw new ArgumentError("form body must be an object");
      body = new URLSearchParams(Object.entries(args.body as Record<string, unknown>).map(([k, v]) => [k, scalar(v)])).toString();
      headers["Content-Type"] = "application/x-www-form-urlencoded";
    }
  }
  const url = new URL(api.base_url + path);
  for (const [k, v] of query) url.searchParams.append(k, v);
  const basePath = new URL(api.base_url).pathname.replace(/\/$/, "");
  if (!url.pathname.startsWith(basePath)) throw new UpstreamBlocked("resolved path escapes the API base path");
  // Defence in depth: URL normalisation must not have added or removed path segments.
  const segments = (s: string) => s.split("/").length;
  if (segments(url.pathname) !== segments(basePath + g.path)) throw new UpstreamBlocked("resolved path does not match the operation's path template");
  checkUrl(api, url);
  return { method: g.method, url, headers, body };
}

export function checkUrl(api: ApiDef, url: URL): void {
  if (url.protocol !== "https:") throw new UpstreamBlocked(`scheme '${url.protocol.replace(":", "")}' is not allowed`);
  if (url.username || url.password) throw new UpstreamBlocked("credentials in URL are not allowed");
  if (!api.allowed_hosts.includes(url.hostname)) throw new UpstreamBlocked(`host '${url.hostname}' is not in allowed_hosts`);
}

async function readCapped(res: Response, max: number): Promise<{ body: Uint8Array; total: number | null; truncated: boolean }> {
  const declared = Number(res.headers.get("content-length") ?? NaN);
  if (!res.body) return { body: new Uint8Array(), total: 0, truncated: false };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (size + value.byteLength > max) {
      chunks.push(value.subarray(0, max - size));
      size = max;
      truncated = true;
      await reader.cancel().catch(() => {});
      break;
    }
    chunks.push(value);
    size += value.byteLength;
  }
  const body = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { body.set(c, off); off += c.byteLength; }
  return { body, total: truncated ? (Number.isFinite(declared) ? declared : null) : size, truncated };
}

export async function execute(
  tool: ToolDef, api: ApiDef, args: Record<string, unknown>, maxBytes: number, fetchImpl: typeof fetch = fetch,
): Promise<ExecResult> {
  const req = buildRequest(tool, api, args); // throws ArgumentError / UpstreamBlocked
  const start = Date.now();
  const requestBytes = req.body ? new TextEncoder().encode(req.body).byteLength : 0;
  const base = { requestBytes, headers: {}, redirects: 0, host: req.url.hostname };
  const signal = AbortSignal.timeout(api.timeout_seconds * 1000);
  let { method, url, body } = req;
  try {
    for (let hop = 0; ; hop++) {
      const res = await fetchImpl(url.toString(), { method, headers: req.headers, body, redirect: "manual", signal });
      if (res.status >= 300 && res.status < 400 && res.headers.get("location")) {
        if (hop >= MAX_REDIRECTS) throw new UpstreamBlocked("too many redirects");
        const next = new URL(res.headers.get("location")!, url);
        checkUrl(api, next); // allow-list re-checked on every hop
        await res.body?.cancel().catch(() => {});
        if (res.status === 303 || ((res.status === 301 || res.status === 302) && method !== "GET" && method !== "HEAD")) {
          method = "GET";
          body = undefined;
        }
        url = next;
        base.redirects = hop + 1;
        continue;
      }
      const { body: data, total, truncated } = await readCapped(res, maxBytes);
      const headers: Record<string, string> = {};
      for (const h of RESPONSE_HEADER_ALLOWLIST) {
        const v = res.headers.get(h);
        if (v) headers[h] = v;
      }
      return {
        ...base, headers, outcome: res.status < 400 ? "success" : "upstream_error", status: res.status,
        contentType: res.headers.get("content-type"), body: data, totalBytes: total, truncated, upstreamMs: Date.now() - start,
      };
    }
  } catch (e) {
    if (e instanceof UpstreamBlocked) throw e;
    const timeout = e instanceof Error && (e.name === "TimeoutError" || e.name === "AbortError");
    return {
      ...base, outcome: timeout ? "timeout" : "error", status: null, contentType: null, body: new Uint8Array(),
      totalBytes: null, truncated: false, upstreamMs: Date.now() - start,
      error: timeout ? `upstream request timed out after ${api.timeout_seconds}s` : `upstream request failed: ${(e as Error).message ?? e}`,
    };
  }
}
