/**
 * Booking middleware core.
 *
 * The shape this demonstrates is the one a Zenoti integration needs:
 *
 *  - the front end never holds a vendor key and never sees a vendor shape
 *  - every vendor call passes through one shared token bucket
 *  - guest-facing reads serve from cache, so a search costs zero vendor calls
 *  - the cross-location fan-out is bounded, never one request per location
 *
 * The vendor client here is a simulator (see catalog.js) so the flow can run
 * publicly without Zenoti credentials. The middleware around it is real.
 */

// ---------------------------------------------------------------------------
// Token bucket: one shared budget for all vendor traffic
// ---------------------------------------------------------------------------

/**
 * Zenoti enforces its rate limit per account, shared across every integration
 * on it. A per-process limiter would let three instances triple the spend, so
 * in production this lives in Redis. The algorithm is identical.
 */
class TokenBucket {
  constructor({ capacity, refillPerMinute }) {
    this.capacity = capacity;
    this.refillPerSecond = refillPerMinute / 60;
    this.tokens = capacity;
    this.lastRefill = Date.now();
    this.granted = 0;
    this.throttled = 0;
  }

  refill() {
    const now = Date.now();
    const elapsed = (now - this.lastRefill) / 1000;
    this.tokens = Math.min(this.capacity, this.tokens + elapsed * this.refillPerSecond);
    this.lastRefill = now;
  }

  /** Take a token, waiting only as long as the bucket requires. */
  async take() {
    this.refill();

    if (this.tokens >= 1) {
      this.tokens -= 1;
      this.granted += 1;
      return { waitedMs: 0 };
    }

    this.throttled += 1;
    const deficit = 1 - this.tokens;
    const waitMs = Math.ceil((deficit / this.refillPerSecond) * 1000);
    await new Promise(resolve => setTimeout(resolve, waitMs));
    this.refill();
    this.tokens = Math.max(0, this.tokens - 1);
    this.granted += 1;
    return { waitedMs: waitMs };
  }

  stats() {
    this.refill();
    return {
      capacity: this.capacity,
      available: Math.floor(this.tokens),
      granted: this.granted,
      throttled: this.throttled
    };
  }
}

// ---------------------------------------------------------------------------
// Cache with single-flight
// ---------------------------------------------------------------------------

class Cache {
  constructor() {
    this.entries = new Map();
    this.inflight = new Map();
    this.hits = 0;
    this.misses = 0;
  }

  get(key) {
    const entry = this.entries.get(key);
    if (!entry) return undefined;
    if (Date.now() > entry.expiresAt) {
      this.entries.delete(key);
      return undefined;
    }
    return entry.value;
  }

  set(key, value, ttlMs) {
    this.entries.set(key, { value, expiresAt: Date.now() + ttlMs });
  }

  invalidate(key) {
    this.entries.delete(key);
  }

  /**
   * Read through the cache, collapsing concurrent misses for the same key
   * into a single upstream call. Ten guests searching the same location and
   * day at once cost one vendor request, not ten.
   */
  async readThrough(key, ttlMs, loader) {
    const cached = this.get(key);
    if (cached !== undefined) {
      this.hits += 1;
      return { value: cached, cached: true };
    }

    if (this.inflight.has(key)) {
      this.hits += 1;
      return { value: await this.inflight.get(key), cached: true };
    }

    this.misses += 1;
    const promise = loader().then(value => {
      this.set(key, value, ttlMs);
      this.inflight.delete(key);
      return value;
    }).catch(error => {
      this.inflight.delete(key);
      throw error;
    });

    this.inflight.set(key, promise);
    return { value: await promise, cached: false };
  }

  stats() {
    const total = this.hits + this.misses;
    return {
      hits: this.hits,
      misses: this.misses,
      hitRate: total === 0 ? 0 : Math.round((this.hits / total) * 100)
    };
  }
}

// ---------------------------------------------------------------------------
// Bounded fan-out
// ---------------------------------------------------------------------------

/**
 * Run tasks through a fixed pool of workers.
 *
 * Availability across 19 locations is 19 upstream calls if run naively, and
 * against Zenoti it is worse: no cross-center endpoint exists, so each
 * location costs a booking create plus a slots read. Bounding the pool is
 * what keeps one guest's search from spending the whole per-minute budget.
 *
 * Failures are isolated: a location that errors returns an error row rather
 * than rejecting the whole search.
 */
async function boundedMap(items, concurrency, task) {
  const results = new Array(items.length);
  let cursor = 0;

  const worker = async () => {
    for (;;) {
      const index = cursor++;
      if (index >= items.length) return;
      try {
        results[index] = { ok: true, value: await task(items[index], index) };
      } catch (error) {
        results[index] = { ok: false, error: error.message };
      }
    }
  };

  await Promise.all(
    Array.from({ length: Math.min(concurrency, items.length) }, worker)
  );

  return results;
}

// ---------------------------------------------------------------------------
// Shared singletons
// ---------------------------------------------------------------------------

const RATE_LIMIT_PER_MINUTE = 60;

// Deliberately below the real ceiling. The limit is shared with whatever else
// the business runs against the same account, so the integration should not
// budget for all of it.
const SELF_IMPOSED_BUDGET = 45;

const bucket = new TokenBucket({
  capacity: 10,
  refillPerMinute: SELF_IMPOSED_BUDGET
});

const cache = new Cache();

module.exports = {
  TokenBucket,
  Cache,
  boundedMap,
  bucket,
  cache,
  RATE_LIMIT_PER_MINUTE,
  SELF_IMPOSED_BUDGET
};
