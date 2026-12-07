// Per-site request budget (token bucket per origin), shared by all runs in
// this process. A 429 with Retry-After pauses the whole site, not only one
// item. A block page puts the site in a cooldown so we stop sending traffic.
export class SiteLimiter {
  private buckets = new Map<string, { tokens: number; last: number; rps: number; burst: number }>();
  private pausedUntil = new Map<string, number>();
  private blockedUntil = new Map<string, { until: number; reason: string }>();

  constructor(private defaults = { rps: 5, burst: 5 }) {}

  configure(origin: string, rps: number, burst = 1) {
    this.buckets.set(origin, { tokens: burst, last: Date.now(), rps, burst });
  }

  /** Wait for a token. Returns the ms waited. */
  async take(origin: string): Promise<number> {
    const start = Date.now();
    for (;;) {
      const b = this.blocked(origin);
      if (b) throw Object.assign(new Error(`site is blocked: ${b}`), { blocked: true });
      const pause = (this.pausedUntil.get(origin) ?? 0) - Date.now();
      if (pause > 0) {
        await sleep(pause);
        continue;
      }
      let bucket = this.buckets.get(origin);
      if (!bucket) {
        bucket = { tokens: this.defaults.burst, last: Date.now(), ...this.defaults };
        this.buckets.set(origin, bucket);
      }
      const now = Date.now();
      bucket.tokens = Math.min(bucket.burst, bucket.tokens + ((now - bucket.last) / 1000) * bucket.rps);
      bucket.last = now;
      if (bucket.tokens >= 1) {
        bucket.tokens -= 1;
        return Date.now() - start;
      }
      await sleep(Math.ceil(((1 - bucket.tokens) / bucket.rps) * 1000));
    }
  }

  /** Pause all requests to a site (after 429 Retry-After). */
  pause(origin: string, ms: number) {
    const until = Date.now() + ms;
    if (until > (this.pausedUntil.get(origin) ?? 0)) this.pausedUntil.set(origin, until);
  }

  block(origin: string, ms: number, reason: string) {
    this.blockedUntil.set(origin, { until: Date.now() + ms, reason });
  }

  blocked(origin: string): string | null {
    const b = this.blockedUntil.get(origin);
    if (!b) return null;
    if (Date.now() > b.until) {
      this.blockedUntil.delete(origin);
      return null;
    }
    return b.reason;
  }

  unblock(origin: string) {
    this.blockedUntil.delete(origin);
  }
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Exponential backoff with jitter. */
export function backoffMs(attempt: number, baseMs = 500, maxMs = 30_000): number {
  const exp = Math.min(maxMs, baseMs * 2 ** attempt);
  return Math.round(exp / 2 + Math.random() * (exp / 2));
}

/** Parse Retry-After (seconds or HTTP date). */
export function parseRetryAfter(v: string | null | undefined): number | undefined {
  if (!v) return undefined;
  if (/^\d+$/.test(v.trim())) return Number(v) * 1000;
  const t = Date.parse(v);
  return Number.isNaN(t) ? undefined : Math.max(0, t - Date.now());
}
