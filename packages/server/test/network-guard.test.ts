import { describe, expect, it } from 'vitest';

describe('test network guard', () => {
  it('installs the global fetch guard for Vitest workers', async () => {
    expect(globalThis.fetch.name).toBe('cra2TestNetworkGuard');
    await expect(globalThis.fetch('http://127.0.0.1:9/__cra2_test_guard__')).rejects.toThrow(
      '测试禁止真实网络请求',
    );
  });
});
