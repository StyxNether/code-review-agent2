import { describe, expect, it } from 'vitest';
import { createLatestRequestGate } from '../src/latest-request';

describe('createLatestRequestGate', () => {
  it('accepts only the newest request and discards older responses', async () => {
    const gate = createLatestRequestGate();
    let resolveFirst: (value: string) => void = () => undefined;
    let resolveSecond: (value: string) => void = () => undefined;
    const first = gate.next();
    const second = gate.next();
    expect(gate.isCurrent(first)).toBe(false);
    expect(gate.isCurrent(second)).toBe(true);

    const firstResponse = new Promise<string>((resolve) => {
      resolveFirst = resolve;
    });
    const secondResponse = new Promise<string>((resolve) => {
      resolveSecond = resolve;
    });
    let displayed = '';
    const apply = (seq: number, value: string): void => {
      if (gate.isCurrent(seq)) {
        displayed = value;
      }
    };
    void secondResponse.then((value) => apply(second, value));
    void firstResponse.then((value) => apply(first, value));
    resolveSecond('新结果');
    await secondResponse;
    resolveFirst('旧结果');
    await firstResponse;
    expect(displayed).toBe('新结果');
  });

  it('invalidates in-flight requests on filter change or unmount', () => {
    const gate = createLatestRequestGate();
    const seq = gate.next();
    expect(gate.isCurrent(seq)).toBe(true);
    gate.invalidate();
    expect(gate.isCurrent(seq)).toBe(false);
    const next = gate.next();
    expect(gate.isCurrent(next)).toBe(true);
    expect(gate.isCurrent(seq)).toBe(false);
  });
});
