// Abuse and cost guard rails for the public demo.
//
//  * Edge-wide rate limits via Cloudflare's rate-limiting binding (per Cloudflare location, approximate).
//    When a binding is missing (local tests), an in-memory bucket per isolate stands in.
//  * A global budget for upstream calls, so the demo can never be used to hammer the public APIs.
//  * A kill switch: set DEMO_DISABLED=1 (dashboard or `wrangler deploy --var DEMO_DISABLED:1`) and every dynamic
//    route answers 503 without doing any work; static pages keep working.
//  * Size-capped body reading, so large bodies are refused before parsing.
import { RateLimiter } from "./ratelimit";

export interface RateLimitBinding { limit(opts: { key: string }): Promise<{ success: boolean }> }

export interface GuardEnv {
  RL_REQUESTS?: RateLimitBinding; // every dynamic request, per IP
  RL_AUTH?: RateLimitBinding; // token minting, DCR, OAuth token endpoint, per IP
  RL_TOOLS?: RateLimitBinding; // tools/call that may reach an upstream, per IP
  RL_UPSTREAM?: RateLimitBinding; // tools/call that may reach an upstream, one global key
  DEMO_DISABLED?: string;
}

export type LimitKind = "requests" | "auth" | "tools" | "upstream";

/** Fallback limits; keep in sync with [[ratelimits]] in wrangler.toml. */
export const LIMITS: Record<LimitKind, { requests: number; per_seconds: number }> = {
  requests: { requests: 120, per_seconds: 60 },
  auth: { requests: 20, per_seconds: 60 },
  tools: { requests: 30, per_seconds: 60 },
  upstream: { requests: 600, per_seconds: 60 },
};

const BINDING: Record<LimitKind, keyof GuardEnv> = { requests: "RL_REQUESTS", auth: "RL_AUTH", tools: "RL_TOOLS", upstream: "RL_UPSTREAM" };
const fallback = new RateLimiter();

/**
 * Both layers must agree: the edge binding (shared across isolates in a location, when Cloudflare enforces it)
 * and a local bucket in this isolate. Measured on 2026-12-19: the binding answered success for 250 concurrent
 * requests against a 120/min limit, so it is not trusted on its own.
 */
export async function allow(env: GuardEnv, kind: LimitKind, key: string): Promise<boolean> {
  const local = fallback.acquire([{ key: `${kind}:${key}`, rate: LIMITS[kind] }]).allowed;
  if (!local) return false;
  const binding = env[BINDING[kind]] as RateLimitBinding | undefined;
  if (!binding) return true;
  try {
    return (await binding.limit({ key: `${kind}:${key}` })).success;
  } catch {
    return true; // the local bucket above already applied
  }
}

export const disabled = (env: GuardEnv) => env.DEMO_DISABLED === "1" || env.DEMO_DISABLED === "true";

export class BodyTooLarge extends Error {}

/** Read a request body as text, refusing anything over `max` bytes without buffering it. */
export async function readText(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get("content-length") ?? NaN);
  if (Number.isFinite(declared) && declared > max) throw new BodyTooLarge();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.byteLength;
    if (size > max) {
      await reader.cancel().catch(() => {});
      throw new BodyTooLarge();
    }
    chunks.push(value);
  }
  const buf = new Uint8Array(size);
  let off = 0;
  for (const c of chunks) { buf.set(c, off); off += c.byteLength; }
  return new TextDecoder().decode(buf);
}

/** Parse a small JSON object body. Anything else (array, null, scalar, bad JSON) is null. */
export async function readJsonObject(req: Request, max: number): Promise<Record<string, unknown> | null> {
  try {
    const v = JSON.parse(await readText(req, max));
    return v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : null;
  } catch (e) {
    if (e instanceof BodyTooLarge) throw e;
    return null;
  }
}
