import { describe, expect, it } from 'vitest';
import { CallUsageSchema, MessageRoleSchema, UsageSummarySchema } from '../src/index.js';

describe('usage schemas', () => {
  it('keeps missing cachedTokens undefined instead of coercing to 0', () => {
    const parsed = CallUsageSchema.parse({ inputTokens: 100, outputTokens: 20 });
    expect(parsed.cachedTokens).toBeUndefined();
    expect('cachedTokens' in parsed).toBe(false);
  });

  it('preserves an explicit zero cachedTokens', () => {
    const parsed = CallUsageSchema.parse({ inputTokens: 100, outputTokens: 20, cachedTokens: 0 });
    expect(parsed.cachedTokens).toBe(0);
  });

  it('validates token counts, cacheHitRate, and raw provider data', () => {
    expect(CallUsageSchema.safeParse({ inputTokens: -1, outputTokens: 0 }).success).toBe(false);
    expect(CallUsageSchema.safeParse({ inputTokens: 10, outputTokens: 0, cacheHitRate: 1.1 }).success).toBe(false);
    expect(
      CallUsageSchema.parse({
        inputTokens: 10,
        outputTokens: 5,
        cachedTokens: 5,
        cacheHitRate: 0.5,
        providerRaw: { prompt_tokens_details: { cached_tokens: 5 } },
      }).cacheHitRate,
    ).toBe(0.5);
    expect(CallUsageSchema.safeParse({ inputTokens: 10, outputTokens: 5, extra: true }).success).toBe(false);
  });

  it('parses a usage summary with per-model breakdown', () => {
    const summary = UsageSummarySchema.parse({
      calls: 2,
      inputTokens: 200,
      outputTokens: 40,
      cachedTokens: 50,
      cachedInputTokens: 200,
      cacheHitRate: 0.25,
      byModel: {
        'DeepSeek/deepseek-flash': {
          calls: 2,
          inputTokens: 200,
          outputTokens: 40,
          cachedTokens: 50,
          cachedInputTokens: 200,
        },
      },
    });
    expect(summary.calls).toBe(2);
    expect(summary.cachedInputTokens).toBe(200);
    expect(summary.byModel?.['DeepSeek/deepseek-flash']?.inputTokens).toBe(200);
    expect(summary.byModel?.['DeepSeek/deepseek-flash']?.cachedInputTokens).toBe(200);
    expect(
      UsageSummarySchema.safeParse({ calls: 0, inputTokens: 0, outputTokens: 0, cachedInputTokens: -1 })
        .success,
    ).toBe(false);
    expect(UsageSummarySchema.safeParse({ calls: -1, inputTokens: 0, outputTokens: 0 }).success).toBe(false);
  });

  it('accepts the message role enum', () => {
    for (const role of ['system', 'user', 'assistant', 'tool']) {
      expect(MessageRoleSchema.safeParse(role).success).toBe(true);
    }
    expect(MessageRoleSchema.safeParse('developer').success).toBe(false);
  });
});
