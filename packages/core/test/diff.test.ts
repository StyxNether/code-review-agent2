import { describe, expect, it } from 'vitest';
import { MAX_DIFF_CHARS, summarizeDiff } from '../src/files/diff.js';

describe('summarizeDiff', () => {
  it('returns unified diff text and exact line counts', () => {
    const result = summarizeDiff('src/a.ts', 'a\nb\nc\n', 'a\nB\nc\n');
    expect(result.diff).toContain('--- src/a.ts');
    expect(result.diff).toContain('+++ src/a.ts');
    expect(result.diff).toContain('@@ -1,3 +1,3 @@');
    expect(result.addedLines).toBe(1);
    expect(result.removedLines).toBe(1);
  });

  it('truncates long diff text while keeping full counts', () => {
    const before = Array.from({ length: 600 }, (_, index) => `old-${String(index)}`).join('\n');
    const after = Array.from({ length: 600 }, (_, index) => `new-${String(index)}`).join('\n');
    const result = summarizeDiff('big.txt', before, after);
    expect(result.addedLines).toBe(600);
    expect(result.removedLines).toBe(600);
    expect(result.diff).toContain('… [diff 过长，已截断，原长度');
    expect(result.diff.length).toBeLessThan(MAX_DIFF_CHARS + 80);
  });

  it('returns an omission marker with estimated counts when diffing times out', () => {
    const before = Array.from({ length: 600 }, (_, index) => `line ${String(index % 20)}`).join('\n');
    const after = Array.from({ length: 600 }, (_, index) =>
      index % 3 === 0 ? `CHANGED ${String(index)}` : `line ${String(index % 20)}`,
    ).join('\n');
    // A negative budget aborts before the first diff iteration, making the
    // timeout fallback deterministic regardless of machine speed.
    const result = summarizeDiff('huge.txt', before, after, { timeoutMs: -1 });
    expect(result.diff).toBe('（变更内容过大或差异计算超时，已省略预览）');
    expect(result.addedLines).toBeGreaterThan(0);
    expect(result.removedLines).toBeGreaterThan(0);

    const trailingNewline = summarizeDiff('newline.txt', 'a\n', 'a', { timeoutMs: -1 });
    expect(trailingNewline.addedLines).toBe(1);
    expect(trailingNewline.removedLines).toBe(1);
  });
});
