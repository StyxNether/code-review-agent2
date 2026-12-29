import { describe, expect, it } from 'vitest';
import {
  KNOWN_THINKING_LEVELS,
  ModelsConfigSchema,
  SettingsSchema,
  ThinkingConfigSchema,
} from '../src/index.js';

const validModels = {
  default: 'DeepSeek/deepseek-flash',
  providers: [
    {
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com',
      models: [
        'deepseek-flash',
        { name: 'deepseek-v4-pro', thinking: { selected: 'high', levels: ['off', 'high'] } },
      ],
    },
  ],
};

describe('config schemas', () => {
  it('accepts string and thinking-object model entries', () => {
    const result = ModelsConfigSchema.parse(validModels);
    expect(result.default).toBe('DeepSeek/deepseek-flash');
    expect(result.providers[0]?.models).toHaveLength(2);
  });

  it('defaults thinking.selected to off', () => {
    const parsed = ThinkingConfigSchema.parse({ levels: ['off', 'high'] });
    expect(parsed.selected).toBe('off');
  });

  it('rejects duplicate thinking levels', () => {
    const result = ThinkingConfigSchema.safeParse({ selected: 'high', levels: ['high', 'high'] });
    expect(result.success).toBe(false);
  });

  it('rejects selected that is not off or listed in levels', () => {
    expect(ThinkingConfigSchema.safeParse({ selected: 'high', levels: ['low'] }).success).toBe(false);
    expect(ThinkingConfigSchema.safeParse({ selected: 'off', levels: ['high'] }).success).toBe(true);
  });

  it('exposes known thinking level names', () => {
    expect(KNOWN_THINKING_LEVELS).toContain('off');
    expect(KNOWN_THINKING_LEVELS).toContain('high');
  });

  it('rejects invalid provider and model names', () => {
    expect(
      ModelsConfigSchema.safeParse({
        default: 'Bad/name/model',
        providers: [{ name: 'Bad/name', base_url: 'https://example.test', models: ['model'] }],
      }).success,
    ).toBe(false);
    expect(
      ModelsConfigSchema.safeParse({
        default: 'P/a',
        providers: [{ name: 'P', base_url: 'https://example.test', models: ['a', 'a'] }],
      }).success,
    ).toBe(false);
  });

  it('rejects duplicate provider names and unknown default references', () => {
    const duplicated = {
      default: 'P/a',
      providers: [
        { name: 'P', base_url: 'https://example.test', models: ['a'] },
        { name: 'P', base_url: 'https://example.test', models: ['b'] },
      ],
    };
    expect(ModelsConfigSchema.safeParse(duplicated).success).toBe(false);
    expect(
      ModelsConfigSchema.safeParse({ ...validModels, default: 'Missing/deepseek-flash' }).success,
    ).toBe(false);
    expect(
      ModelsConfigSchema.safeParse({ ...validModels, default: 'DeepSeek/missing' }).success,
    ).toBe(false);
    expect(ModelsConfigSchema.safeParse({ ...validModels, default: 'DeepSeek' }).success).toBe(false);
  });

  it('fills default settings and rejects unknown fields', () => {
    const parsed = SettingsSchema.parse({});
    expect(parsed).toEqual({
      permissionMode: 'ask',
      rounds: { default: 10, limit: 50 },
      memory: { enabled: true },
      compaction: { threshold: 0.8 },
      command: { timeoutMs: 120_000 },
    });
    expect(SettingsSchema.safeParse({ unknownField: true }).success).toBe(false);
    expect(SettingsSchema.safeParse({ memory: { enabled: false } }).success).toBe(true);
  });

  it('validates settings ranges and relations', () => {
    expect(SettingsSchema.safeParse({ permissionMode: 'yolo' }).success).toBe(false);
    expect(SettingsSchema.safeParse({ rounds: { default: 30, limit: 10 } }).success).toBe(false);
    expect(SettingsSchema.safeParse({ rounds: { default: 0, limit: 10 } }).success).toBe(false);
    expect(SettingsSchema.safeParse({ compaction: { threshold: 1.5 } }).success).toBe(false);
    expect(SettingsSchema.safeParse({ compaction: { threshold: 0 } }).success).toBe(false);
    expect(SettingsSchema.safeParse({ command: { timeoutMs: 600_001 } }).success).toBe(false);
    const parsed = SettingsSchema.parse({ permissionMode: 'auto', rounds: { default: 5, limit: 20 } });
    expect(parsed.permissionMode).toBe('auto');
    expect(parsed.rounds).toEqual({ default: 5, limit: 20 });
  });
});
