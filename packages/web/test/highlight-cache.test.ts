import { describe, expect, it } from 'vitest';
import { createBoundedCache } from '../src/highlight-cache';

describe('bounded highlight cache', () => {
  it('caches values and evicts the least recently used entry at capacity', () => {
    const cache = createBoundedCache<string, number>(2);
    expect(cache.has('a')).toBe(false);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(2);
    // Reading `a` makes it the most recently used entry, so `b` is evicted.
    expect(cache.get('a')).toBe(1);
    cache.set('c', 3);
    expect(cache.has('b')).toBe(false);
    expect(cache.get('a')).toBe(1);
    expect(cache.get('c')).toBe(3);
    expect(cache.size).toBe(2);
  });

  it('overwrites existing keys without growing and can cache undefined values', () => {
    const cache = createBoundedCache<string, number | undefined>(2);
    cache.set('missing', undefined);
    expect(cache.has('missing')).toBe(true);
    expect(cache.get('missing')).toBeUndefined();
    cache.set('a', 1);
    cache.set('a', 2);
    expect(cache.size).toBe(2);
    expect(cache.get('a')).toBe(2);
    cache.clear();
    expect(cache.size).toBe(0);
    expect(cache.has('a')).toBe(false);
  });

  it('treats capacity below one as a single entry', () => {
    const cache = createBoundedCache<string, number>(0);
    cache.set('a', 1);
    cache.set('b', 2);
    expect(cache.size).toBe(1);
    expect(cache.get('b')).toBe(2);
  });
});
