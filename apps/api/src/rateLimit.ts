interface BucketState {
  count: number;
  resetAt: number;
}

const MAX_BUCKETS = 5000;
const SWEEP_INTERVAL_MS = 30_000;

/**
 * Bounded per-isolate rate limiter protecting write endpoints
 * (uploads, auth, comments, reactions, abuse reports) against burst spam
 * while guaranteeing O(1) amortized memory and CPU bounds.
 */
export class MemoryRateLimiter {
  private readonly buckets = new Map<string, BucketState>();
  private lastSweepMs = 0;

  check(key: string, maxRequests: number, windowMs: number, nowMs: number = Date.now()): boolean {
    if (this.buckets.size >= MAX_BUCKETS && nowMs - this.lastSweepMs >= SWEEP_INTERVAL_MS) {
      this.lastSweepMs = nowMs;
      for (const [k, state] of this.buckets.entries()) {
        if (state.resetAt <= nowMs) this.buckets.delete(k);
      }
    }

    const current = this.buckets.get(key);
    if (!current || current.resetAt <= nowMs) {
      // Enforce hard cap via FIFO eviction of oldest entries so attackers cannot OOM the isolate
      if (!current && this.buckets.size >= MAX_BUCKETS) {
        const oldestKey = this.buckets.keys().next().value;
        if (oldestKey !== undefined) this.buckets.delete(oldestKey);
      }
      this.buckets.set(key, { count: 1, resetAt: nowMs + windowMs });
      return true;
    }

    if (current.count >= maxRequests) {
      return false;
    }

    current.count += 1;
    return true;
  }
}
