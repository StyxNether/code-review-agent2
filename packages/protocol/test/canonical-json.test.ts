import { describe, expect, it } from 'vitest';
import { canonicalJson } from '../src/index.js';

describe('canonicalJson', () => {
  it('sorts object keys recursively and is independent of insertion order', () => {
    const first = canonicalJson({ b: 1, a: { d: 2, c: 3 } });
    const second = canonicalJson({ a: { c: 3, d: 2 }, b: 1 });
    expect(first).toBe('{"a":{"c":3,"d":2},"b":1}');
    expect(second).toBe(first);
  });

  it('preserves array order while sorting nested objects', () => {
    expect(canonicalJson([{ b: 1, a: 2 }, [3, { z: 1, y: 0 }]])).toBe(
      '[{"a":2,"b":1},[3,{"y":0,"z":1}]]',
    );
  });

  it('omits undefined object properties and serializes primitives deterministically', () => {
    expect(canonicalJson({ b: undefined, a: null, n: -0, t: true, s: '中文' })).toBe(
      '{"a":null,"n":0,"s":"中文","t":true}',
    );
    expect(canonicalJson('"')).toBe('"\\""');
  });

  it('throws on values outside the JSON data model', () => {
    expect(() => canonicalJson([undefined])).toThrow(TypeError);
    expect(() => canonicalJson(Number.NaN)).toThrow(TypeError);
    expect(() => canonicalJson(Number.POSITIVE_INFINITY)).toThrow(TypeError);
    expect(() => canonicalJson(1n)).toThrow(TypeError);
    expect(() => canonicalJson(() => undefined)).toThrow(TypeError);
    expect(() => canonicalJson(undefined)).toThrow(TypeError);
  });

  it('rejects circular references', () => {
    const value: Record<string, unknown> = { a: 1 };
    value.self = value;
    expect(() => canonicalJson(value)).toThrow(TypeError);
  });

  it('allows the same object in sibling positions', () => {
    const shared = { b: 1, a: 2 };
    expect(canonicalJson({ x: shared, y: shared })).toBe('{"x":{"a":2,"b":1},"y":{"a":2,"b":1}}');
  });
});
