// Token buckets, same semantics as the Python MemoryRateLimiter. Per isolate (best effort): Cloudflare runs many
// isolates, so the effective limit is higher than configured. Good enough to keep a public demo polite.
import type { Rate } from "./bundle";

export interface Bucket { key: string; rate: Rate }
export interface RateResult { allowed: boolean; retryAfter: number; remaining: number; key?: string }

const MAX_KEYS = 20_000;

export class RateLimiter {
  private state = new Map<string, [number, number]>(); // key -> [tokens, lastTs]
  constructor(private clock: () => number = () => Date.now() / 1000) {}

  private level(b: Bucket, now: number): number {
    const cap = b.rate.requests;
    const [tokens, last] = this.state.get(b.key) ?? [cap, now];
    return Math.min(cap, tokens + (now - last) * (cap / b.rate.per_seconds));
  }

  acquire(buckets: Bucket[]): RateResult {
    const now = this.clock();
    const levels = buckets.map((b) => [b, this.level(b, now)] as const);
    const empty = levels.filter(([, l]) => l < 1);
    if (empty.length) {
      const wait = (b: Bucket, l: number) => (1 - l) / (b.rate.requests / b.rate.per_seconds);
      const [b, l] = empty.reduce((a, c) => (wait(c[0], c[1]) > wait(a[0], a[1]) ? c : a));
      for (const [bb, ll] of levels) this.state.set(bb.key, [ll, now]);
      return { allowed: false, retryAfter: Math.ceil(wait(b, l)), remaining: 0, key: b.key };
    }
    for (const [b, l] of levels) this.state.set(b.key, [l - 1, now]);
    if (this.state.size > MAX_KEYS) {
      const oldest = [...this.state.entries()].sort((a, b) => a[1][1] - b[1][1]).slice(0, MAX_KEYS / 2);
      for (const [k] of oldest) this.state.delete(k);
    }
    return { allowed: true, retryAfter: 0, remaining: Math.min(...levels.map(([, l]) => Math.floor(l - 1))) };
  }
}
