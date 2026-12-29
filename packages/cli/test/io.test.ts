import { PassThrough } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { createNodeIo } from '../src/io.js';

describe('createNodeIo interactive confirm', () => {
  it('keeps buffered lines across consecutive prompts instead of hanging', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const io = createNodeIo({ input, output, isTTY: true });
    input.write('y\nn\n\nyes\n');
    input.end();
    try {
      expect(await io.confirm('q1', false)).toBe(true);
      expect(await io.confirm('q2', true)).toBe(false);
      expect(await io.confirm('q3', true)).toBe(true);
      expect(await io.confirm('q4', false)).toBe(true);
    } finally {
      io.dispose?.();
    }
  });

  it('resolves to the default when stdin closes before an answer arrives', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    input.end();
    const io = createNodeIo({ input, output, isTTY: true });
    try {
      expect(await io.confirm('continue?', false)).toBe(false);
      expect(await io.confirm('delete?', true)).toBe(true);
    } finally {
      io.dispose?.();
    }
  });
});
