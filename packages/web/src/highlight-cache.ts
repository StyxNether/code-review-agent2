export interface BoundedCache<K, V> {
  readonly size: number;
  has(key: K): boolean;
  get(key: K): V | undefined;
  set(key: K, value: V): void;
  clear(): void;
}

/**
 * Small LRU-style bounded map used to memoize syntax-highlight results across
 * re-renders without letting highlighter output grow without bound.
 */
export function createBoundedCache<K, V>(capacity: number): BoundedCache<K, V> {
  const limit = Math.max(1, Math.floor(capacity));
  const entries = new Map<K, V>();
  return {
    get size(): number {
      return entries.size;
    },
    has(key: K): boolean {
      return entries.has(key);
    },
    get(key: K): V | undefined {
      if (!entries.has(key)) {
        return undefined;
      }
      const value = entries.get(key) as V;
      entries.delete(key);
      entries.set(key, value);
      return value;
    },
    set(key: K, value: V): void {
      if (entries.has(key)) {
        entries.delete(key);
      } else if (entries.size >= limit) {
        const oldest = entries.keys().next();
        if (!oldest.done) {
          entries.delete(oldest.value);
        }
      }
      entries.set(key, value);
    },
    clear(): void {
      entries.clear();
    },
  };
}
