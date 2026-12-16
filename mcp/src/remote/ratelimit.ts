/** Fixed-window counter keyed by string, with a hard cap on tracked keys (oldest evicted first) so it cannot grow without bound. */
export class RateLimiter {
  private readonly buckets = new Map<string, { windowStart: number; count: number }>();

  constructor(
    private readonly limit: number,
    private readonly windowMs: number,
    private readonly maxKeys: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Counts one hit. `retryAfterSec` is set when the hit is refused. */
  hit(key: string): { ok: true } | { ok: false; retryAfterSec: number } {
    const t = this.now();
    let b = this.buckets.get(key);
    if (!b || t - b.windowStart >= this.windowMs) {
      if (!b && this.buckets.size >= this.maxKeys) this.evict(t);
      b = { windowStart: t, count: 0 };
      this.buckets.set(key, b);
    }
    b.count++;
    if (b.count > this.limit) {
      return { ok: false, retryAfterSec: Math.max(1, Math.ceil((b.windowStart + this.windowMs - t) / 1000)) };
    }
    return { ok: true };
  }

  /** Whether `key` is already over its budget in the current window, without counting anything. */
  blocked(key: string): { blocked: false } | { blocked: true; retryAfterSec: number } {
    const t = this.now();
    const b = this.buckets.get(key);
    if (!b || t - b.windowStart >= this.windowMs || b.count < this.limit) return { blocked: false };
    return { blocked: true, retryAfterSec: Math.max(1, Math.ceil((b.windowStart + this.windowMs - t) / 1000)) };
  }

  get size(): number {
    return this.buckets.size;
  }

  private evict(t: number): void {
    for (const [k, b] of this.buckets) {
      if (t - b.windowStart >= this.windowMs) this.buckets.delete(k);
    }
    // Still full of live windows: drop the oldest insertions.
    for (const k of this.buckets.keys()) {
      if (this.buckets.size < this.maxKeys) break;
      this.buckets.delete(k);
    }
  }
}
