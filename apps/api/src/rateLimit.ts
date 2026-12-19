interface BucketState {
  count: number;
  resetAt: number;
}

/**
 * Lightweight per-isolate sliding-window rate limiter protecting write endpoints
 * (uploads, comments, reactions, abuse reports) against burst spam.
 */
export class MemoryRateLimiter {
  private readonly buckets = new Map<string, BucketState>();

  check(key: string, maxRequests: number, windowMs: number, nowMs: number = Date.now()): boolean {
    if (this.buckets.size > 5000) {
      for (const [k, state] of this.buckets.entries()) {
        if (state.resetAt <= nowMs) this.buckets.delete(k);
      }
    }

    const current = this.buckets.get(key);
    if (!current || current.resetAt <= nowMs) {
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
