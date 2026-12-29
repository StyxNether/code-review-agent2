import { describe, expect, it } from 'vitest';
import {
  LLMError,
  ThinkingLevelError,
  isBudgetLevel,
  isKnownThinkingLevel,
  parseCallUsage,
  parseMessageUsage,
  parseUsageMetadata,
  resolveTemperature,
  resolveThinkingParams,
  translateLLMError,
} from '../src/index.js';

describe('thinking level mapping', () => {
  it('maps every documented selector to request-body fields', () => {
    expect(resolveThinkingParams('off')).toEqual({ thinking: { type: 'disabled' } });
    expect(resolveThinkingParams('disabled')).toEqual({ thinking: { type: 'disabled' } });
    expect(resolveThinkingParams('on')).toEqual({ thinking: { type: 'enabled' } });
    expect(resolveThinkingParams('none')).toEqual({ reasoning_effort: 'none' });
    for (const level of ['minimal', 'low', 'medium', 'high']) {
      expect(resolveThinkingParams(level)).toEqual({ reasoning_effort: level });
    }
    expect(resolveThinkingParams('max')).toEqual({
      reasoning_effort: 'high',
      thinking: { type: 'enabled' },
    });
    expect(resolveThinkingParams('enabled')).toEqual({ enable_thinking: true });
    expect(resolveThinkingParams('enable-off')).toEqual({ enable_thinking: false });
    expect(resolveThinkingParams('budget:2048')).toEqual({ thinking_budget: 2048 });
    expect(resolveThinkingParams('analysis')).toEqual({ analysis: true });
    expect(resolveThinkingParams('  high  ')).toEqual({ reasoning_effort: 'high' });
  });

  it('rejects empty and malformed budget selectors', () => {
    for (const name of ['', '   ', 'budget:0', 'budget:-1', 'budget:abc', 'budget:', 'budget:+5', 'budget:１']) {
      expect(() => resolveThinkingParams(name)).toThrowError(ThinkingLevelError);
    }
    for (const reserved of ['model', 'temperature', 'stream', 'messages', 'extra_body']) {
      expect(() => resolveThinkingParams(reserved)).toThrowError(ThinkingLevelError);
    }
    expect(isBudgetLevel('budget:1')).toBe(true);
    expect(isBudgetLevel('budget:0')).toBe(false);
    expect(isKnownThinkingLevel('high')).toBe(true);
    expect(isKnownThinkingLevel('budget:42')).toBe(true);
    expect(isKnownThinkingLevel('analysis')).toBe(false);
  });

  it('returns fresh objects on every call', () => {
    const first = resolveThinkingParams('max');
    const second = resolveThinkingParams('max');
    expect(first).toEqual(second);
    expect(first).not.toBe(second);
    expect(first.thinking).not.toBe(second.thinking);
  });
});

describe('usage parsing', () => {
  it('parses OpenAI prompt_tokens_details.cached_tokens and reasoning tokens', () => {
    const usage = parseCallUsage({
      prompt_tokens: 1000,
      completion_tokens: 200,
      total_tokens: 1200,
      prompt_tokens_details: { cached_tokens: 400 },
      completion_tokens_details: { reasoning_tokens: 50 },
    });
    expect(usage).toMatchObject({
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 400,
      reasoningTokens: 50,
      cacheHitRate: 0.4,
    });
    expect(usage?.providerRaw?.prompt_tokens).toBe(1000);
  });

  it('parses DeepSeek prompt_cache_hit_tokens / prompt_cache_miss_tokens', () => {
    const hit = parseCallUsage({
      prompt_tokens: 500,
      completion_tokens: 50,
      prompt_cache_hit_tokens: 300,
      prompt_cache_miss_tokens: 200,
    });
    expect(hit?.cachedTokens).toBe(300);
    expect(hit?.cacheHitRate).toBe(0.6);

    const missOnly = parseCallUsage({
      prompt_tokens: 500,
      completion_tokens: 50,
      prompt_cache_miss_tokens: 200,
    });
    expect(missOnly?.cachedTokens).toBe(300);
    expect(missOnly?.cacheHitRate).toBe(0.6);
  });

  it('prefers prompt_tokens_details.cached_tokens over vendor hit fields', () => {
    const usage = parseCallUsage({
      prompt_tokens: 500,
      completion_tokens: 50,
      prompt_cache_hit_tokens: 300,
      prompt_tokens_details: { cached_tokens: 350 },
    });
    expect(usage?.cachedTokens).toBe(350);
  });

  it('keeps unknown cached tokens undefined and never coerces to 0', () => {
    const usage = parseCallUsage({ prompt_tokens: 100, completion_tokens: 20 });
    expect(usage?.cachedTokens).toBeUndefined();
    expect(usage?.cacheHitRate).toBeUndefined();
    expect(usage !== undefined && 'cachedTokens' in usage).toBe(false);
    expect(usage !== undefined && 'cacheHitRate' in usage).toBe(false);
  });

  it('preserves an explicit zero cached-token report', () => {
    const usage = parseCallUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: 0 },
    });
    expect(usage?.cachedTokens).toBe(0);
    expect(usage?.cacheHitRate).toBe(0);
  });

  it('ignores malformed usage values and returns undefined without token counts', () => {
    expect(parseCallUsage(undefined)).toBeUndefined();
    expect(parseCallUsage('weird')).toBeUndefined();
    expect(parseCallUsage({})).toBeUndefined();
    const junk = parseCallUsage({
      prompt_tokens: '100',
      completion_tokens: -5,
      prompt_tokens_details: 'nope',
    });
    expect(junk).toBeUndefined();

    const partial = parseCallUsage({
      prompt_tokens: 100,
      completion_tokens: 20,
      prompt_tokens_details: { cached_tokens: -1 },
      prompt_cache_hit_tokens: 'bad',
    });
    expect(partial?.cachedTokens).toBeUndefined();
    expect(partial?.cacheHitRate).toBeUndefined();
  });

  it('parses LangChain usage_metadata as fallback and prefers raw provider usage', () => {
    const mapped = parseUsageMetadata({
      input_tokens: 5231,
      output_tokens: 412,
      input_token_details: { cache_read: 4096 },
      output_token_details: { reasoning: 300 },
    });
    expect(mapped).toMatchObject({
      inputTokens: 5231,
      outputTokens: 412,
      cachedTokens: 4096,
      reasoningTokens: 300,
    });
    expect(mapped?.cacheHitRate).toBeCloseTo(4096 / 5231);

    const message = {
      usage_metadata: { input_tokens: 10, output_tokens: 5 },
      response_metadata: {
        usage: {
          prompt_tokens: 500,
          completion_tokens: 50,
          prompt_cache_hit_tokens: 250,
        },
      },
    };
    const preferred = parseMessageUsage(message);
    expect(preferred?.inputTokens).toBe(500);
    expect(preferred?.cachedTokens).toBe(250);
    expect(preferred?.cacheHitRate).toBe(0.5);

    const fallback = parseMessageUsage({
      usage_metadata: {
        input_tokens: 10,
        output_tokens: 5,
        input_token_details: { cache_read: 4 },
      },
      response_metadata: {},
    });
    expect(fallback?.inputTokens).toBe(10);
    expect(fallback?.cachedTokens).toBe(4);
  });
});

describe('LLM error translation', () => {
  const fakeKey = 'sk-test-secret-1234567890';

  it('maps 401/403 to non-retryable auth errors with masked guidance', () => {
    for (const status of [401, 403]) {
      const error = Object.assign(new Error(`Incorrect API key provided: ${fakeKey}`), { status });
      const translated = translateLLMError(error, { secrets: [fakeKey] });
      expect(translated).toBeInstanceOf(LLMError);
      expect(translated.code).toBe('auth');
      expect(translated.retryable).toBe(false);
      expect(translated.status).toBe(status);
      expect(translated.message).toContain('认证失败');
      expect(translated.message).not.toContain(fakeKey);
      expect(translated.message).toContain('sk-***');
    }
  });

  it('marks 429 / 5xx / timeouts / network failures as retryable', () => {
    const rate = translateLLMError(Object.assign(new Error(`429 for ${fakeKey}`), { status: 429 }));
    expect(rate.code).toBe('rate_limit');
    expect(rate.retryable).toBe(true);
    expect(rate.message).not.toContain(fakeKey);

    const quota = translateLLMError(
      Object.assign(new Error('You exceeded your current quota'), {
        status: 429,
        code: 'insufficient_quota',
      }),
    );
    expect(quota.code).toBe('rate_limit');
    expect(quota.retryable).toBe(false);
    expect(quota.message).toContain('额度');

    const server = translateLLMError(Object.assign(new Error('internal error'), { status: 502 }));
    expect(server.code).toBe('server');
    expect(server.retryable).toBe(true);

    const requestTimeout = translateLLMError(
      Object.assign(new Error('request timeout'), { status: 408 }),
    );
    expect(requestTimeout.code).toBe('timeout');
    expect(requestTimeout.retryable).toBe(true);

    const timeout = translateLLMError(
      Object.assign(new Error('Request timed out.'), { name: 'APIConnectionTimeoutError' }),
    );
    expect(timeout.code).toBe('timeout');
    expect(timeout.retryable).toBe(true);

    const network = translateLLMError(
      Object.assign(new Error('connection error'), { name: 'APIConnectionError' }),
    );
    expect(network.code).toBe('network');
    expect(network.retryable).toBe(true);
  });

  it('classifies 400 context-length errors separately from other 400s', () => {
    const context = translateLLMError(
      Object.assign(new Error('maximum context length exceeded'), { status: 400 }),
    );
    expect(context.code).toBe('context_length');
    expect(context.retryable).toBe(false);
    const invalid = translateLLMError(
      Object.assign(new Error('tool_calls must not be empty'), { status: 400 }),
    );
    expect(invalid.code).toBe('invalid_request');
    expect(invalid.retryable).toBe(false);
    const missing = translateLLMError(Object.assign(new Error('not found'), { status: 404 }));
    expect(missing.code).toBe('not_found');
  });

  it('treats aborts as non-retryable and stream-phase errors as non-retryable', () => {
    const abort = translateLLMError(Object.assign(new Error('cancelled'), { name: 'AbortError' }));
    expect(abort.code).toBe('aborted');
    expect(abort.retryable).toBe(false);

    const midStream = translateLLMError(new Error('socket hang up'), {
      duringStream: true,
    });
    expect(midStream.code).toBe('stream_interrupted');
    expect(midStream.retryable).toBe(false);

    // HTTP-status errors happen before the stream body is established and keep
    // their normal classification.
    const statusError = translateLLMError(
      Object.assign(new Error('server error'), { status: 500 }),
      { duringStream: true },
    );
    expect(statusError.code).toBe('server');
    expect(statusError.retryable).toBe(true);

    const retryableButMid = translateLLMError(new LLMError({ code: 'timeout', message: 'timed out', retryable: true }), {
      duringStream: true,
    });
    expect(retryableButMid.code).toBe('stream_interrupted');
    expect(retryableButMid.retryable).toBe(false);
  });

  it('passes through existing LLMError instances and masks unknown error text', () => {
    const existing = new LLMError({ code: 'invalid_request', message: 'bad', retryable: false });
    expect(translateLLMError(existing)).toBe(existing);
    const unknown = translateLLMError(new Error(`unexpected failure with ${fakeKey}`));
    expect(unknown.code).toBe('unknown');
    expect(unknown.retryable).toBe(false);
    expect(unknown.message).not.toContain(fakeKey);
  });
});

describe('temperature policy', () => {
  it('defaults to 0.2 only for non-reasoning models and honors explicit overrides', () => {
    expect(resolveTemperature({ reasoning: false })).toBe(0.2);
    expect(resolveTemperature({ reasoning: true })).toBeUndefined();
    expect(resolveTemperature({ reasoning: true, temperature: 0.7 })).toBe(0.7);
    expect(resolveTemperature({ reasoning: false, temperature: 0 })).toBe(0);
  });
});
