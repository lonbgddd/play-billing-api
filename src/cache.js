import { LRUCache } from 'lru-cache';

/**
 * Small bounded LRU with TTL + "single-flight" helper so N concurrent requests
 * for the same key trigger only one expensive call.
 */
export function createCache({ max, ttl }) {
  const lru = new LRUCache({ max, ttl, updateAgeOnGet: false });
  const inflight = new Map();
  return {
    get: (k) => lru.get(k),
    has: (k) => lru.has(k),
    set: (k, v, opts) => lru.set(k, v, opts),
    del: (k) => lru.delete(k),
    size: () => lru.size,
    async once(key, fn) {
      const running = inflight.get(key);
      if (running) return running;
      const p = (async () => fn())().finally(() => inflight.delete(key));
      inflight.set(key, p);
      return p;
    },
  };
}
