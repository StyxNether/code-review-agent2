import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { EVENT_TYPES, EventEnvelopeBaseSchema, EventTypeSchema, eventEnvelopeSchema } from '../src/index.js';

const envelope = {
  seq: 3,
  ts: '2026-12-29T10:00:00.000Z',
  sessionId: 'sess_1',
  type: 'message.delta',
  data: { text: 'hello' },
};

describe('event envelope schema', () => {
  it('contains the full Design §12.3 event union', () => {
    expect(new Set(EVENT_TYPES).size).toBe(EVENT_TYPES.length);
    for (const type of ['run.completed', 'approval.requested', 'context.compacted', 'cache.prefix_changed', 'error']) {
      expect(EventTypeSchema.safeParse(type).success).toBe(true);
    }
    expect(EventTypeSchema.safeParse('unknown.event').success).toBe(false);
  });

  it('parses a base envelope with optional runId', () => {
    expect(EventEnvelopeBaseSchema.parse(envelope).seq).toBe(3);
    expect(EventEnvelopeBaseSchema.parse({ ...envelope, runId: 'run_1' }).runId).toBe('run_1');
  });

  it('validates typed data through eventEnvelopeSchema', () => {
    const schema = eventEnvelopeSchema(z.object({ text: z.string() }));
    expect(schema.safeParse(envelope).success).toBe(true);
    expect(schema.safeParse({ ...envelope, data: { text: 1 } }).success).toBe(false);
  });

  it('rejects malformed seq, timestamps, ids, and extra properties', () => {
    expect(EventEnvelopeBaseSchema.safeParse({ ...envelope, seq: -1 }).success).toBe(false);
    expect(EventEnvelopeBaseSchema.safeParse({ ...envelope, seq: 1.5 }).success).toBe(false);
    expect(EventEnvelopeBaseSchema.safeParse({ ...envelope, ts: 'not-a-date' }).success).toBe(false);
    expect(EventEnvelopeBaseSchema.safeParse({ ...envelope, sessionId: '' }).success).toBe(false);
    expect(EventEnvelopeBaseSchema.safeParse({ ...envelope, extra: true }).success).toBe(false);
  });
});
