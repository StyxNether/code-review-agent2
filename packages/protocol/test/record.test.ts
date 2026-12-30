import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { isRecord } from '../src/record.js';
import { isRecord as isRecordFromBarrel } from '../src/index.js';

describe('isRecord', () => {
  it('accepts plain objects and rejects null, arrays and primitives', () => {
    expect(isRecord({})).toBe(true);
    expect(isRecord({ a: 1 })).toBe(true);
    expect(isRecord(Object.create(null))).toBe(true);
    expect(isRecord([])).toBe(false);
    expect(isRecord(null)).toBe(false);
    expect(isRecord(undefined)).toBe(false);
    expect(isRecord('x')).toBe(false);
    expect(isRecord(1)).toBe(false);
    expect(isRecord(true)).toBe(false);
    expect(isRecordFromBarrel).toBe(isRecord);
  });
});

describe('@cra2/protocol/record subpath export', () => {
  it('declares the built entry points in package.json exports', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as {
      exports?: Record<string, unknown>;
    };
    expect(pkg.exports?.['./record']).toEqual({
      types: './dist/record.d.ts',
      import: './dist/record.js',
      default: './dist/record.js',
    });
  });
});
