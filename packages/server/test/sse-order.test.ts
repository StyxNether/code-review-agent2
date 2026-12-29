import { describe, expect, it } from 'vitest';
import type { EventEnvelope } from '@cra2/protocol';
import { createDurableOrderer } from '../src/sse.js';

function event(seq: number): EventEnvelope {
  return {
    seq,
    ts: '2026-12-29T00:00:00.000Z',
    sessionId: 's1',
    type: 'error',
    data: { code: `e${String(seq)}`, message: `seq ${String(seq)}` },
  };
}

describe('createDurableOrderer', () => {
  it('buffers out-of-order durable events and delivers them strictly by seq', () => {
    const delivered: number[] = [];
    const orderer = createDurableOrderer(0, (envelope) => delivered.push(envelope.seq));
    orderer.push(event(2));
    expect(delivered).toEqual([]);
    orderer.push(event(4));
    orderer.push(event(1));
    expect(delivered).toEqual([1, 2]);
    orderer.push(event(3));
    expect(delivered).toEqual([1, 2, 3, 4]);
  });

  it('starts from the replay after-seq and ignores duplicates or older events', () => {
    const delivered: number[] = [];
    const orderer = createDurableOrderer(5, (envelope) => delivered.push(envelope.seq));
    orderer.push(event(4));
    orderer.push(event(5));
    orderer.push(event(7));
    orderer.push(event(7));
    orderer.push(event(6));
    orderer.push(event(6));
    orderer.push(event(8));
    expect(delivered).toEqual([6, 7, 8]);
  });
});
