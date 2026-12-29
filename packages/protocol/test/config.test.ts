import { describe, expect, it } from 'vitest';
import {
  ApiKeyWriteSchema,
  ConfigSnapshotSchema,
  ConfigWriteRequestSchema,
  KNOWN_THINKING_LEVELS,
  ModelsConfigSchema,
  ModelsConfigWriteSchema,
  OnboardingRequestSchema,
  ProviderConfigViewSchema,
  ProviderPresetSchema,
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

  it('accepts per-model temperature overrides and rejects out-of-range values', () => {
    const parsed = ModelsConfigSchema.parse({
      default: 'P/a',
      providers: [
        {
          name: 'P',
          base_url: 'https://example.test',
          models: [{ name: 'a', temperature: 0.7, thinking: { selected: 'high', levels: ['off', 'high'] } }],
        },
      ],
    });
    const model = parsed.providers[0]?.models[0];
    expect(typeof model === 'object' ? model.temperature : undefined).toBe(0.7);
    expect(
      ModelsConfigSchema.safeParse({
        default: 'P/a',
        providers: [{ name: 'P', base_url: 'https://example.test', models: [{ name: 'a', temperature: 2.5 }] }],
      }).success,
    ).toBe(false);
    expect(
      ModelsConfigSchema.safeParse({
        default: 'P/a',
        providers: [{ name: 'P', base_url: 'https://example.test', models: [{ name: 'a', temperature: -0.1 }] }],
      }).success,
    ).toBe(false);
  });
});

describe('config write DTOs', () => {
  const writeModels = {
    default: 'DeepSeek/deepseek-flash',
    providers: [
      {
        name: 'DeepSeek',
        base_url: 'https://api.deepseek.com',
        api_key: 'sk-write-value',
        models: ['deepseek-flash'],
      },
    ],
  };

  it('defines API key write semantics: omitted, explicit null, non-empty string only', () => {
    expect(ApiKeyWriteSchema.safeParse(undefined).success).toBe(false);
    expect(ApiKeyWriteSchema.safeParse(null).success).toBe(true);
    expect(ApiKeyWriteSchema.safeParse('sk-1').success).toBe(true);
    expect(ApiKeyWriteSchema.parse('  sk-trimmed  ')).toBe('sk-trimmed');
    expect(ApiKeyWriteSchema.safeParse('').success).toBe(false);
    expect(ApiKeyWriteSchema.safeParse('   ').success).toBe(false);
    expect(ModelsConfigWriteSchema.safeParse(writeModels).success).toBe(true);
    const { api_key: _droppedKey, ...providerWithoutKey } = writeModels.providers[0]!;
    const omitted = ModelsConfigWriteSchema.parse({
      ...writeModels,
      providers: [providerWithoutKey],
    });
    expect('api_key' in (omitted.providers[0] ?? {})).toBe(false);
    expect(
      ModelsConfigWriteSchema.safeParse({
        ...writeModels,
        providers: [{ ...writeModels.providers[0], api_key: '' }],
      }).success,
    ).toBe(false);
    expect(
      ModelsConfigWriteSchema.safeParse({
        ...writeModels,
        providers: [{ ...writeModels.providers[0], api_key: null }],
      }).success,
    ).toBe(true);
  });

  it('validates config write request shape and rejects empty payloads', () => {
    expect(ConfigWriteRequestSchema.safeParse({}).success).toBe(false);
    expect(ConfigWriteRequestSchema.safeParse({ unknown: true }).success).toBe(false);
    expect(ConfigWriteRequestSchema.safeParse({ settings: { permissionMode: 'auto' } }).success).toBe(true);
    expect(ConfigWriteRequestSchema.safeParse({ models: writeModels }).success).toBe(true);
  });

  it('validates onboarding requests against provider and default model', () => {
    const request = {
      provider: {
        preset_id: 'deepseek',
        name: 'DeepSeek',
        base_url: 'https://api.deepseek.com',
        models: ['deepseek-flash', { name: 'deepseek-v4-pro', thinking: { selected: 'off', levels: ['off', 'high'] } }],
        api_key: 'sk-onboarding',
      },
      default: 'DeepSeek/deepseek-flash',
      api_key_storage: 'env',
      permission_mode: 'auto',
    };
    expect(OnboardingRequestSchema.parse(request).api_key_storage).toBe('env');
    expect(OnboardingRequestSchema.safeParse({ ...request, api_key_storage: 'vault' }).success).toBe(false);
    expect(
      OnboardingRequestSchema.safeParse({ ...request, provider: { ...request.provider, api_key: '' } }).success,
    ).toBe(false);
    expect(OnboardingRequestSchema.safeParse({ ...request, default: 'Other/deepseek-flash' }).success).toBe(false);
    expect(OnboardingRequestSchema.safeParse({ ...request, default: 'DeepSeek/missing' }).success).toBe(false);
    expect(OnboardingRequestSchema.safeParse({ ...request, default: 'bad' }).success).toBe(false);
  });

  it('parses public config snapshot DTOs without exposing plaintext keys', () => {
    const providerView = ProviderConfigViewSchema.parse({
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com',
      models: ['deepseek-flash'],
      has_api_key: true,
      api_key_masked: 'sk-***abcd',
    });
    expect(providerView.api_key_masked).toBe('sk-***abcd');
    expect(ProviderConfigViewSchema.safeParse({ ...providerView, api_key: 'sk-secret' }).success).toBe(false);
    const snapshot = ConfigSnapshotSchema.parse({
      settings: {},
      models: { default: 'DeepSeek/deepseek-flash', providers: [providerView] },
      needs_onboarding: false,
      data_dir: '/tmp/cra2',
      config_errors: [],
    });
    expect(snapshot.settings.permissionMode).toBe('ask');
    expect(snapshot.models?.providers[0]?.has_api_key).toBe(true);
    expect(ConfigSnapshotSchema.safeParse({ ...snapshot, models: null }).success).toBe(true);
  });

  it('parses provider preset DTOs', () => {
    const preset = ProviderPresetSchema.parse({
      id: 'kimi',
      name: 'Kimi',
      base_url: 'https://api.moonshot.cn/v1',
      env_var: 'CRA2_MOONSHOT_API_KEY',
      description: 'Kimi / Moonshot 官方 OpenAI 兼容 API',
      api_key_url: 'https://platform.moonshot.cn/console/api-keys',
      models: [
        { name: 'kimi-k2.6', thinking: { selected: 'off', levels: ['off', 'on'] } },
        {
          name: 'kimi-k3',
          thinking: { selected: 'high', levels: ['low', 'high'] },
          thinking_note: 'always-on',
          context_window: 1_048_576,
          max_output_tokens: 131_072,
          supports_tools: true,
          supports_vision: true,
        },
      ],
      thinking_note: 'k3 always-on',
    });
    expect(preset.models).toHaveLength(2);
    expect(preset.models[1]?.context_window).toBe(1_048_576);
    expect(ProviderPresetSchema.safeParse({ ...preset, models: [] }).success).toBe(false);
    expect(
      ProviderPresetSchema.safeParse({ ...preset, api_key_url: 'javascript:alert(1)' }).success,
    ).toBe(false);
    expect(
      ProviderPresetSchema.safeParse({ ...preset, docs_url: 'ftp://example.test/docs' }).success,
    ).toBe(false);
  });

  it('validates optional model metadata fields on model entries', () => {
    const withMetadata = {
      default: 'DeepSeek/deepseek-flash',
      providers: [
        {
          name: 'DeepSeek',
          base_url: 'https://api.deepseek.com',
          models: [
            {
              name: 'deepseek-flash',
              temperature: 0.2,
              thinking: { selected: 'off', levels: ['off', 'low', 'high'] },
              context_window: 1_048_576,
              max_output_tokens: 393_216,
              supports_tools: true,
              supports_vision: true,
            },
          ],
        },
      ],
    };
    expect(ModelsConfigSchema.safeParse(withMetadata).success).toBe(true);
    const invalidContext = structuredClone(withMetadata);
    invalidContext.providers[0]!.models[0]!.context_window = 0;
    expect(ModelsConfigSchema.safeParse(invalidContext).success).toBe(false);
    const fractionalOutput = structuredClone(withMetadata);
    fractionalOutput.providers[0]!.models[0]!.max_output_tokens = 12.5;
    expect(ModelsConfigSchema.safeParse(fractionalOutput).success).toBe(false);
    const invalidFlag = structuredClone(withMetadata) as unknown as {
      providers: Array<{ models: Array<Record<string, unknown>> }>;
    };
    invalidFlag.providers[0]!.models[0]!.supports_tools = 'yes';
    expect(ModelsConfigSchema.safeParse(invalidFlag).success).toBe(false);
  });
});
