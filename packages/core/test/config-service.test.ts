import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ConfigError,
  createConfigService,
  loadEnvVars,
  loadModels,
  loadSettings,
  maskApiKey,
  resolveCommandTimeoutMs,
  type ConfigServiceOptions,
  type ResolvedModel,
} from '../src/index.js';

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createService(overrides: Partial<ConfigServiceOptions> = {}) {
  const appHome = overrides.appHome ?? tempDir('cra2-m1-');
  const homeDir = overrides.homeDir ?? tempDir('cra2-home-');
  const legacyHome = overrides.legacyHome ?? path.join(homeDir, '.cra');
  return createConfigService({
    appHome,
    homeDir,
    legacyHome,
    env: {},
    clock: () => new Date('2026-12-29T12:00:00.000Z'),
    ...overrides,
  });
}

const baseModels = {
  default: 'DeepSeek/deepseek-flash',
  providers: [
    {
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com',
      api_key: 'sk-inline-key-1234',
      models: [
        'deepseek-flash',
        {
          name: 'deepseek-v4-pro',
          thinking: { selected: 'high', levels: ['off', 'high'] },
          temperature: 0.6,
        },
      ],
    },
  ],
};

describe('settings.json store', () => {
  it('returns defaults when missing and validates + backs up on write', () => {
    const service = createService();
    const missing = loadSettings(service.paths);
    expect(missing.exists).toBe(false);
    expect(missing.valid).toBe(true);
    expect(missing.settings.permissionMode).toBe('ask');

    const written = service.writeSettings({ permissionMode: 'auto' });
    expect(written.permissionMode).toBe('auto');
    expect(written.command.timeoutMs).toBe(120_000);
    expect(existsSync(service.paths.settingsPath)).toBe(true);
    const onDisk = JSON.parse(readFileSync(service.paths.settingsPath, 'utf8')) as Record<string, unknown>;
    expect(onDisk.permissionMode).toBe('auto');

    // Second write keeps the previous content as settings.json.bak.
    service.writeSettings({ permissionMode: 'full' });
    const backup = JSON.parse(readFileSync(`${service.paths.settingsPath}.bak`, 'utf8')) as {
      permissionMode: string;
    };
    expect(backup.permissionMode).toBe('auto');
  });

  it('rejects unknown fields without touching disk', () => {
    const service = createService();
    expect(() => service.writeSettings({ unknownField: true })).toThrowError(ConfigError);
    expect(existsSync(service.paths.settingsPath)).toBe(false);
  });

  it('reports corrupt files and reads defaults without overwriting', () => {
    const service = createService();
    writeFileSync(service.paths.settingsPath, '{broken', 'utf8');
    const loaded = loadSettings(service.paths);
    expect(loaded.exists).toBe(true);
    expect(loaded.valid).toBe(false);
    expect(loaded.settings.permissionMode).toBe('ask');
    expect(loaded.errors.join(' ')).toContain('settings.json');
    expect(readFileSync(service.paths.settingsPath, 'utf8')).toBe('{broken');
  });

  it('deep-merges partial patches onto existing settings', () => {
    const service = createService();
    service.writeSettings({ permissionMode: 'auto', command: { timeoutMs: 5000 } });
    const updated = service.updateSettings({ command: { timeoutMs: 9000 } });
    expect(updated.permissionMode).toBe('auto');
    expect(updated.command.timeoutMs).toBe(9000);
    expect(() => service.updateSettings({ command: { timeoutMs: 1, bogus: 1 } })).toThrowError(
      ConfigError,
    );
  });

  it('refuses to silently overwrite a corrupt settings.json on update', () => {
    const service = createService();
    writeFileSync(service.paths.settingsPath, '{broken', 'utf8');
    expect(() => service.updateSettings({ permissionMode: 'auto' })).toThrowError(ConfigError);
    expect(readFileSync(service.paths.settingsPath, 'utf8')).toBe('{broken');
  });

  it('accepts UTF-8 BOM-prefixed JSON files', () => {
    const service = createService();
    writeFileSync(
      service.paths.settingsPath,
      `\uFEFF${JSON.stringify({ permissionMode: 'full' })}`,
      'utf8',
    );
    const loaded = loadSettings(service.paths);
    expect(loaded.valid).toBe(true);
    expect(loaded.settings.permissionMode).toBe('full');
  });
});

describe('models.json store and key write semantics', () => {
  it('validates models and preserves backup', () => {
    const service = createService();
    expect(() =>
      service.writeModels({
        default: 'P/a',
        providers: [{ name: 'P', base_url: 'https://x.test', models: ['a', 'a'] }],
      }),
    ).toThrowError(ConfigError);
    expect(existsSync(service.paths.modelsPath)).toBe(false);

    service.writeModels(baseModels);
    expect(loadModels(service.paths).models?.default).toBe('DeepSeek/deepseek-flash');
    service.writeModels({ ...baseModels, default: 'DeepSeek/deepseek-v4-pro' });
    const backup = JSON.parse(readFileSync(`${service.paths.modelsPath}.bak`, 'utf8')) as {
      default: string;
    };
    expect(backup.default).toBe('DeepSeek/deepseek-flash');
  });

  it('applies omitted / null / empty-string API key write semantics', () => {
    const service = createService();
    service.writeModelsWithKeySemantics(baseModels);

    const omittedKeyRequest = {
      default: 'DeepSeek/deepseek-flash',
      providers: [
        {
          name: 'DeepSeek',
          base_url: 'https://api.deepseek.com',
          models: ['deepseek-flash', 'deepseek-v4-pro'],
        },
      ],
    };
    const preserved = service.writeModelsWithKeySemantics(omittedKeyRequest);
    expect(preserved.providers[0]?.api_key).toBe('sk-inline-key-1234');

    const beforeEmpty = readFileSync(service.paths.modelsPath, 'utf8');
    expect(() =>
      service.writeModelsWithKeySemantics({
        ...omittedKeyRequest,
        providers: [{ ...omittedKeyRequest.providers[0], api_key: '' }],
      }),
    ).toThrowError(ConfigError);
    expect(readFileSync(service.paths.modelsPath, 'utf8')).toBe(beforeEmpty);

    const cleared = service.writeModelsWithKeySemantics({
      ...omittedKeyRequest,
      providers: [{ ...omittedKeyRequest.providers[0], api_key: null }],
    });
    expect(cleared.providers[0]?.api_key).toBeUndefined();
    expect('api_key' in (cleared.providers[0] ?? {})).toBe(false);
  });

  it('masks keys in public views', () => {
    const service = createService();
    service.writeModels(baseModels);
    const snapshot = service.getSnapshot();
    const provider = snapshot.models?.providers[0];
    expect(provider?.has_api_key).toBe(true);
    expect(provider?.api_key_masked).toBe(maskApiKey('sk-inline-key-1234'));
    expect(provider?.api_key_masked).not.toBe('sk-inline-key-1234');
    expect(JSON.stringify(snapshot)).not.toContain('sk-inline-key-1234');
  });

  it('rejects whitespace-only keys on write and keeps snapshots safe for whitespace keys on disk', () => {
    const service = createService();
    expect(() =>
      service.writeModelsWithKeySemantics({
        default: 'DeepSeek/deepseek-flash',
        providers: [
          {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            api_key: '   ',
            models: ['deepseek-flash'],
          },
        ],
      }),
    ).toThrowError(ConfigError);
    expect(existsSync(service.paths.modelsPath)).toBe(false);

    writeFileSync(
      service.paths.modelsPath,
      JSON.stringify({
        default: 'DeepSeek/deepseek-flash',
        providers: [
          {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            api_key: '   ',
            models: ['deepseek-flash'],
          },
        ],
      }),
      'utf8',
    );
    const snapshot = service.getSnapshot();
    expect(snapshot.models?.providers[0]?.has_api_key).toBe(false);
    expect(snapshot.models?.providers[0]?.api_key_masked).toBeUndefined();
  });

  it('reflects env-provided keys in snapshots', () => {
    const service = createService({ env: { CRA2_DEEPSEEK_API_KEY: 'sk-from-env-5678' } });
    service.writeModels({
      default: 'DeepSeek/deepseek-flash',
      providers: [
        { name: 'DeepSeek', base_url: 'https://api.deepseek.com', models: ['deepseek-flash'] },
      ],
    });
    const provider = service.getSnapshot().models?.providers[0];
    expect(provider?.has_api_key).toBe(true);
    expect(provider?.api_key_masked).toBe(maskApiKey('sk-from-env-5678'));
    expect(JSON.stringify(service.getSnapshot())).not.toContain('sk-from-env-5678');
  });
});

describe('model resolution and priority', () => {
  it('returns null and needs onboarding when nothing is configured', () => {
    const service = createService();
    expect(service.resolveModel()).toBeNull();
    expect(service.needsOnboarding()).toBe(true);
    const snapshot = service.getSnapshot();
    expect(snapshot.needs_onboarding).toBe(true);
    expect(snapshot.models).toBeNull();
    expect(snapshot.settings.permissionMode).toBe('ask');
  });

  it('infers the env-fallback provider from a unique preset model and explicit provider', () => {
    const openai = createService({
      env: { CRA2_OPENAI_API_KEY: 'sk-openai-env', CRA2_MODEL: 'gpt-5' },
    });
    const resolved = openai.resolveModel();
    expect(resolved).toMatchObject({
      provider: null,
      model: 'gpt-5',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-env',
      thinking: 'none',
      keySource: 'env',
    });
    // Without the matching provider key, do not leak another provider's key.
    const crossProvider = createService({
      env: { CRA2_DEEPSEEK_API_KEY: 'sk-deepseek-only', CRA2_MODEL: 'gpt-5' },
    });
    expect(crossProvider.resolveModel()).toBeNull();

    const explicitProvider = createService({
      env: { CRA2_OPENAI_API_KEY: 'sk-openai-env' },
    });
    expect(explicitProvider.resolveModel({ provider: 'OpenAI' })).toMatchObject({
      model: 'gpt-6-astra',
      baseUrl: 'https://api.openai.com/v1',
    });
    expect(explicitProvider.resolveModel({ modelRef: 'Kimi/kimi-k3' })).toBeNull();
    expect(() => explicitProvider.resolveModel({ provider: 'Unknown' })).toThrowError(ConfigError);
  });

  it('falls back to env vars (CRA2 -> CRA -> SE_CodeAgent) when models.json is absent', () => {
    const direct = createService({ env: { CRA2_DEEPSEEK_API_KEY: 'sk-env-direct' } });
    const resolved = direct.resolveModel();
    expect(resolved).toMatchObject({
      provider: null,
      model: 'deepseek-flash',
      baseUrl: 'https://api.deepseek.com',
      apiKey: 'sk-env-direct',
      thinking: 'off',
      reasoning: true,
      keySource: 'env',
      envVar: 'CRA2_DEEPSEEK_API_KEY',
    });
    expect(resolved?.modelRef).toBe('Environment/deepseek-flash');
    // models.json is the onboarding source of truth; env fallback alone still counts as unconfigured.
    expect(direct.needsOnboarding()).toBe(true);

    const legacy = createService({ env: { CRA_DEEPSEEK_API_KEY: 'sk-legacy', HOME: 'C:/h' } });
    expect(legacy.resolveModel()?.keySource).toBe('legacy');
    expect(legacy.resolveModel()?.apiKey).toBe('sk-legacy');

    const shared = createService({ env: { SE_CodeAgent: 'sk-shared' } });
    expect(shared.resolveModel()?.apiKey).toBe('sk-shared');
    expect(shared.resolveModel()?.envVar).toBe('SE_CodeAgent');

    const disabled = createService({
      env: { SE_CodeAgent: 'sk-shared', CRA_DEEPSEEK_API_KEY: 'sk-old', CRA2_DISABLE_LEGACY_IMPORT: '1' },
    });
    expect(disabled.resolveModel()).toBeNull();

    const both = createService({
      env: {
        CRA2_DEEPSEEK_API_KEY: 'sk-new',
        CRA_DEEPSEEK_API_KEY: 'sk-old',
        CRA2_MODEL: 'deepseek-v4-pro',
        CRA_MODEL: 'legacy-model',
        CRA2_BASE_URL: 'https://new.test',
        CRA_BASE_URL: 'https://old.test',
      },
    });
    const chosen = both.resolveModel();
    expect(chosen?.apiKey).toBe('sk-new');
    expect(chosen?.model).toBe('deepseek-v4-pro');
    expect(chosen?.baseUrl).toBe('https://new.test');
  });

  it('resolves models.json default and honors explicit model/provider/modelRef overrides', () => {
    const service = createService();
    service.writeModels(baseModels);
    const resolved = service.resolveModel();
    expect(resolved).toMatchObject({
      provider: 'DeepSeek',
      model: 'deepseek-flash',
      modelRef: 'DeepSeek/deepseek-flash',
      thinking: 'off',
      reasoning: true,
      keySource: 'inline',
    });

    const pro = service.resolveModel({ modelRef: 'DeepSeek/deepseek-v4-pro' });
    expect(pro?.thinking).toBe('high');
    expect(pro?.temperature).toBe(0.6);
    expect(pro?.reasoning).toBe(true);

    const overriddenThinking = service.resolveModel({ provider: 'DeepSeek', model: 'deepseek-v4-pro', thinking: 'low' });
    expect(overriddenThinking?.thinking).toBe('low');
    expect(overriddenThinking?.temperature).toBe(0.6);

    const byModel = service.resolveModel({ model: 'deepseek-v4-pro' });
    expect(byModel?.modelRef).toBe('DeepSeek/deepseek-v4-pro');

    expect(() => service.resolveModel({ modelRef: 'Missing/x' })).toThrowError(ConfigError);
    expect(() => service.resolveModel({ model: 'nope' })).toThrowError(ConfigError);
  });

  it('detects ambiguous model names and unknown providers', () => {
    const service = createService();
    service.writeModels({
      default: 'A/shared',
      providers: [
        { name: 'A', base_url: 'https://a.test', api_key: 'sk-a', models: ['shared'] },
        { name: 'B', base_url: 'https://b.test', api_key: 'sk-b', models: ['shared'] },
      ],
    });
    expect(() => service.resolveModel({ model: 'shared' })).toThrowError(/多个供应商/);
    expect(service.resolveModel({ provider: 'B', model: 'shared' })?.baseUrl).toBe('https://b.test');
    expect(() => service.resolveModel({ provider: 'C' })).toThrowError(ConfigError);
  });

  it('reports missing keys as ConfigError and falls back to env when inline key is absent', () => {
    const service = createService({ env: { CRA2_DEEPSEEK_API_KEY: 'sk-env-fallback' } });
    service.writeModels({
      default: 'DeepSeek/deepseek-flash',
      providers: [
        {
          name: 'DeepSeek',
          base_url: 'https://api.deepseek.com',
          models: ['deepseek-flash'],
        },
      ],
    });
    const resolved = service.resolveModel();
    expect(resolved?.apiKey).toBe('sk-env-fallback');
    expect(resolved?.keySource).toBe('env');

    const noKey = createService();
    noKey.writeModels({
      default: 'DeepSeek/deepseek-flash',
      providers: [
        { name: 'DeepSeek', base_url: 'https://api.deepseek.com', models: ['deepseek-flash'] },
      ],
    });
    expect(() => noKey.resolveModel()).toThrowError(ConfigError);
    expect(noKey.needsOnboarding()).toBe(true);
  });

  it('classifies non-reasoning custom models separately from reasoning models', () => {
    const service = createService();
    service.writeModels({
      default: 'Local/llama-3.1-8b',
      providers: [
        {
          name: 'Local',
          base_url: 'https://local.test/v1',
          api_key: 'sk-local',
          models: ['llama-3.1-8b', { name: 'gpt-5', temperature: 0.4 }],
        },
      ],
    });
    const nonReasoning = service.resolveModel();
    expect(nonReasoning?.reasoning).toBe(false);
    expect(nonReasoning?.thinking).toBeUndefined();
    expect(nonReasoning?.temperature).toBeUndefined();
    const reasoning = service.resolveModel({ modelRef: 'Local/gpt-5' });
    expect(reasoning?.reasoning).toBe(true);
    expect(reasoning?.temperature).toBe(0.4);
  });

  it('exposes optional model metadata from entries and presets on ResolvedModel', () => {
    const service = createService();
    service.writeModels({
      default: 'DeepSeek/deepseek-flash',
      providers: [
        {
          name: 'DeepSeek',
          base_url: 'https://api.deepseek.com',
          api_key: 'sk-deepseek',
          models: [
            {
              name: 'deepseek-flash',
              context_window: 512_000,
              max_output_tokens: 8_192,
              supports_tools: true,
              supports_vision: false,
            },
            {
              name: 'deepseek-v4-pro',
              context_window: 1_048_576,
              max_output_tokens: 16_384,
              supports_tools: false,
            },
          ],
        },
        {
          name: 'Kimi',
          base_url: 'https://api.moonshot.cn/v1',
          api_key: 'sk-kimi',
          models: ['kimi-k3', { name: 'kimi-k2.6' }],
        },
        {
          name: 'Custom',
          base_url: 'https://custom.test/v1',
          api_key: 'sk-custom',
          models: ['plain-model'],
        },
      ],
    });
    const entryMetadata = service.resolveModel();
    expect(entryMetadata).toMatchObject({
      modelRef: 'DeepSeek/deepseek-flash',
      contextWindow: 512_000,
      maxOutputTokens: 8_192,
      supportsTools: true,
      supportsVision: false,
    });
    // Object entries are explicit: omitted metadata is not backfilled from the preset.
    const explicitObject = service.resolveModel({ modelRef: 'DeepSeek/deepseek-v4-pro' });
    expect(explicitObject).toMatchObject({
      contextWindow: 1_048_576,
      maxOutputTokens: 16_384,
      supportsTools: false,
    });
    expect(explicitObject?.supportsVision).toBeUndefined();
    const clearedObject = service.resolveModel({ modelRef: 'Kimi/kimi-k2.6' });
    expect(clearedObject?.thinking).toBeUndefined();
    expect(clearedObject?.maxOutputTokens).toBeUndefined();
    expect(clearedObject?.contextWindow).toBeUndefined();
    // Legacy shorthand string entries inherit preset hints.
    const stringEntry = service.resolveModel({ modelRef: 'Kimi/kimi-k3' });
    expect(stringEntry).toMatchObject({
      thinking: 'high',
      contextWindow: 1_048_576,
      maxOutputTokens: 131_072,
      supportsTools: true,
      supportsVision: true,
    });
    const custom = service.resolveModel({ modelRef: 'Custom/plain-model' });
    expect(custom?.contextWindow).toBeUndefined();
    expect(custom?.maxOutputTokens).toBeUndefined();
  });

  it('rejects corrupt models.json instead of silently falling back', () => {
    const service = createService({ env: { CRA2_DEEPSEEK_API_KEY: 'sk-env' } });
    writeFileSync(service.paths.modelsPath, '{"default": 123}', 'utf8');
    expect(() => service.resolveModel()).toThrowError(ConfigError);
    expect(service.getSnapshot().config_errors.length).toBeGreaterThan(0);
  });

  it('rejects blank or relative appHome/dataDir instead of resolving against cwd', () => {
    const base = { homeDir: tempDir('cra2-home-') };
    expect(() => createConfigService({ ...base, appHome: '' })).toThrowError(ConfigError);
    expect(() => createConfigService({ ...base, appHome: '   ' })).toThrowError(ConfigError);
    expect(() => createConfigService({ ...base, appHome: 'relative/home' })).toThrowError(ConfigError);
    const abs = tempDir('cra2-m1-');
    expect(() => createConfigService({ ...base, appHome: abs, dataDir: '' })).toThrowError(ConfigError);
    expect(() => createConfigService({ ...base, appHome: abs, dataDir: 'relative/data' })).toThrowError(
      ConfigError,
    );
  });

  it('treats an explicit enabling thinking override as a reasoning model for temperature', () => {
    const service = createService();
    service.writeModels({
      default: 'Local/llama-3.1-8b',
      providers: [
        { name: 'Local', base_url: 'https://local.test/v1', api_key: 'sk-local', models: ['llama-3.1-8b'] },
      ],
    });
    expect(service.resolveModel()?.reasoning).toBe(false);
    expect(service.resolveModel({ thinking: 'high' })?.reasoning).toBe(true);
    expect(service.resolveModel({ thinking: 'off' })?.reasoning).toBe(false);
  });
});

describe('CRA2_* numeric env fallbacks', () => {
  it('reads exec timeout, max context tokens and port with legacy fallback', () => {
    const defaults = createService();
    expect(defaults.getExecTimeoutSeconds()).toBeUndefined();
    expect(defaults.getMaxContextTokens()).toBe(100_000);
    expect(defaults.getPort()).toBeUndefined();

    const configured = createService({
      env: {
        CRA2_EXEC_TIMEOUT: '30',
        CRA2_MAX_CONTEXT_TOKENS: '64000',
        CRA2_PORT: '4321',
      },
    });
    expect(configured.getExecTimeoutSeconds()).toBe(30);
    expect(configured.getMaxContextTokens()).toBe(64_000);
    expect(configured.getPort()).toBe(4321);

    const legacy = createService({ env: { CRA_EXEC_TIMEOUT: '15', CRA_MAX_CONTEXT_TOKENS: '2000' } });
    expect(legacy.getExecTimeoutSeconds()).toBe(15);
    expect(legacy.getMaxContextTokens()).toBe(2000);

    const disabled = createService({
      env: { CRA_EXEC_TIMEOUT: '15', CRA2_DISABLE_LEGACY_IMPORT: 'true' },
    });
    expect(disabled.getExecTimeoutSeconds()).toBeUndefined();
  });

  it('rejects malformed or out-of-range numeric env values', () => {
    expect(() => createService({ env: { CRA2_EXEC_TIMEOUT: 'abc' } }).getExecTimeoutSeconds()).toThrowError(
      ConfigError,
    );
    expect(() => createService({ env: { CRA2_EXEC_TIMEOUT: '0' } }).getExecTimeoutSeconds()).toThrowError(
      ConfigError,
    );
    expect(() => createService({ env: { CRA2_MAX_CONTEXT_TOKENS: '-5' } }).getMaxContextTokens()).toThrowError(
      ConfigError,
    );
    expect(() => createService({ env: { CRA2_PORT: '70000' } }).getPort()).toThrowError(ConfigError);
  });
});

describe('per-model context budget resolution', () => {
  const budgetModels = {
    default: 'DeepSeek/deepseek-flash',
    providers: [
      {
        name: 'DeepSeek',
        base_url: 'https://api.deepseek.com',
        api_key: 'sk-inline-key-1234',
        models: [
          'deepseek-flash',
          { name: 'custom-object', context_window: 300_000 },
          { name: 'explicit-empty' },
        ],
      },
      {
        name: 'Local',
        base_url: 'https://local.test/v1',
        api_key: 'sk-local',
        models: [{ name: 'deepseek-flash', context_window: 128_000 }],
      },
    ],
  };

  it('resolves context_window from object entries, shorthand presets and returns undefined when unknown', () => {
    const service = createService();
    service.writeModels(budgetModels);
    expect(service.getModelContextWindow('DeepSeek/custom-object')).toBe(300_000);
    // Shorthand string entries inherit preset metadata; object entries are explicit.
    expect(service.getModelContextWindow('DeepSeek/deepseek-flash')).toBe(1_048_576);
    expect(service.getModelContextWindow('Local/deepseek-flash')).toBe(128_000);
    expect(service.getModelContextWindow('DeepSeek/explicit-empty')).toBeUndefined();
    expect(service.getModelContextWindow('DeepSeek/missing')).toBeUndefined();
    expect(service.getModelContextWindow('Unknown/model')).toBeUndefined();
    expect(service.getModelContextWindow('bad-ref')).toBeUndefined();
  });

  it('derives model budgets: context_window default, explicit env cap, fallback', () => {
    const service = createService();
    service.writeModels(budgetModels);
    expect(service.getExplicitMaxContextTokens()).toBeUndefined();
    // Without an explicit env budget, model metadata supplies the default (not 100k).
    expect(service.getModelBudget('DeepSeek/deepseek-flash')).toBe(1_048_576);
    expect(service.getModelBudget('DeepSeek/custom-object')).toBe(300_000);

    // An explicit env budget caps the model window.
    const capped = createService({ env: { CRA2_MAX_CONTEXT_TOKENS: '200000' } });
    capped.writeModels(budgetModels);
    expect(capped.getExplicitMaxContextTokens()).toBe(200_000);
    expect(capped.getModelBudget('DeepSeek/deepseek-flash')).toBe(200_000);

    // An explicit env budget larger than the window still yields the window.
    const raised = createService({ env: { CRA2_MAX_CONTEXT_TOKENS: '2000000' } });
    raised.writeModels(budgetModels);
    expect(raised.getModelBudget('DeepSeek/deepseek-flash')).toBe(1_048_576);
    expect(raised.getModelBudget('DeepSeek/explicit-empty')).toBe(2_000_000);
    // No model metadata and no explicit env: legacy 100k default.
    expect(service.getModelBudget('DeepSeek/explicit-empty')).toBe(100_000);
    expect(service.getModelBudget('Unknown/model')).toBe(100_000);
  });

  it('resolves preset hints for env-fallback model refs without models.json', () => {
    const service = createService({ env: { CRA2_DEEPSEEK_API_KEY: 'sk-env-key-1234' } });
    expect(service.getModelContextWindow('Environment/deepseek-flash')).toBe(1_048_576);
    expect(service.getModelBudget('Environment/deepseek-flash')).toBe(1_048_576);
    expect(service.getModelContextWindow('DeepSeek/deepseek-flash')).toBe(1_048_576);
    // Ambiguous preset model names still resolve when all presets agree (glm-5.3).
    expect(service.getModelContextWindow('Environment/glm-5.3')).toBe(1_000_000);
    expect(service.getModelContextWindow('Environment/unknown-model')).toBeUndefined();
  });

  it('does not inherit preset metadata for object entries even when the provider matches a preset', () => {
    const service = createService();
    service.writeModels({
      default: 'Kimi/kimi-k3',
      providers: [
        {
          name: 'Kimi',
          base_url: 'https://api.moonshot.cn/v1',
          api_key: 'sk-test-key-1234',
          models: [{ name: 'kimi-k3' }, 'kimi-k2.6'],
        },
      ],
    });
    // Object entry without context_window is explicit: no preset (1,048,576) inheritance.
    expect(service.getModelContextWindow('Kimi/kimi-k3')).toBeUndefined();
    expect(service.getModelBudget('Kimi/kimi-k3')).toBe(100_000);
    // Shorthand string entry still inherits preset metadata (262,144).
    expect(service.getModelContextWindow('Kimi/kimi-k2.6')).toBe(262_144);
    expect(service.getModelBudget('Kimi/kimi-k2.6')).toBe(262_144);
  });

  it('treats a corrupt models.json as unknown metadata instead of falling back to presets', () => {
    const service = createService();
    writeFileSync(service.paths.modelsPath, '{ invalid json', 'utf8');
    expect(service.getModelContextWindow('DeepSeek/deepseek-flash')).toBeUndefined();
    expect(service.getModelBudget('DeepSeek/deepseek-flash')).toBe(100_000);
  });

  it('rejects malformed explicit budget env values through the budget resolver', () => {
    const service = createService({ env: { CRA2_MAX_CONTEXT_TOKENS: '-5' } });
    expect(() => service.getExplicitMaxContextTokens()).toThrowError(ConfigError);
    expect(() => service.getModelBudget('DeepSeek/deepseek-flash')).toThrowError(ConfigError);
  });
});

describe('env-stored keys and env-vars.json registry', () => {
  it('registers env var name + timestamp without storing the value', async () => {
    const calls: Array<{ op: string; name: string; value?: string }> = [];
    const service = createService({
      envWriter: {
        set(name, value) {
          calls.push({ op: 'set', name, value });
        },
        remove(name) {
          calls.push({ op: 'remove', name });
        },
      },
    });
    const result = await service.setEnvApiKey('DeepSeek', 'sk-env-secret-9999');
    expect(result).toEqual({
      envVar: 'CRA2_DEEPSEEK_API_KEY',
      setAt: '2026-12-29T12:00:00.000Z',
      persisted: true,
    });
    expect(calls).toEqual([{ op: 'set', name: 'CRA2_DEEPSEEK_API_KEY', value: 'sk-env-secret-9999' }]);
    const raw = readFileSync(service.paths.envVarsPath, 'utf8');
    expect(raw).toContain('CRA2_DEEPSEEK_API_KEY');
    expect(raw).toContain('2026-12-29T12:00:00.000Z');
    expect(raw).not.toContain('sk-env-secret-9999');
    expect(service.listEnvVarRegistrations()).toEqual([
      { name: 'CRA2_DEEPSEEK_API_KEY', set_at: '2026-12-29T12:00:00.000Z' },
    ]);

    const removed = await service.removeRegisteredEnvVar('CRA2_DEEPSEEK_API_KEY');
    expect(removed).toBe(true);
    expect(calls.at(-1)).toEqual({ op: 'remove', name: 'CRA2_DEEPSEEK_API_KEY' });
    expect(service.listEnvVarRegistrations()).toEqual([]);
    expect(await service.removeRegisteredEnvVar('CRA2_NOT_THERE_API_KEY')).toBe(false);
  });

  it('protects pre-existing non-registered env vars unless overwrite is requested', async () => {
    const writes: string[] = [];
    const service = createService({
      env: { CRA2_DEEPSEEK_API_KEY: 'sk-user-owned' },
      envWriter: {
        set(name, value) {
          writes.push(`set:${name}=${value}`);
        },
        remove(name) {
          writes.push(`remove:${name}`);
        },
      },
    });
    await expect(service.setEnvApiKey('DeepSeek', 'sk-new-value')).rejects.toMatchObject({
      code: 'env_var_exists',
    });
    expect(writes).toEqual([]);
    // Same value is harmless and may be registered.
    const same = await service.setEnvApiKey('DeepSeek', 'sk-user-owned');
    expect(same.persisted).toBe(true);
    // Registered after that, so subsequent writes are allowed.
    const updated = await service.setEnvApiKey('DeepSeek', 'sk-new-value');
    expect(updated.persisted).toBe(true);
    expect(writes).toEqual([
      'set:CRA2_DEEPSEEK_API_KEY=sk-user-owned',
      'set:CRA2_DEEPSEEK_API_KEY=sk-new-value',
    ]);
    expect(service.resolveModel()?.apiKey).toBe('sk-new-value');
  });

  it('requires an injected env writer for env-stored keys and removals', async () => {
    const service = createService();
    await expect(service.setEnvApiKey('DeepSeek', 'sk-value')).rejects.toMatchObject({
      code: 'env_var_invalid',
    });
    expect(existsSync(service.paths.envVarsPath)).toBe(false);
  });

  it('refuses to modify corrupt env-vars.json and reports corrupt registry safely', async () => {
    const service = createService({
      envWriter: {
        set() {
          // unreachable for corrupt registry
        },
        remove() {
          // unreachable for corrupt registry
        },
      },
    });
    writeFileSync(service.paths.envVarsPath, '{broken', 'utf8');
    expect(loadEnvVars(service.paths).valid).toBe(false);
    expect(service.readEnvVars().valid).toBe(false);
    expect(service.listEnvVarRegistrations()).toEqual([]);
    await expect(service.setEnvApiKey('DeepSeek', 'sk-value')).rejects.toMatchObject({
      code: 'env_var_invalid',
    });
    await expect(service.removeRegisteredEnvVar('CRA2_DEEPSEEK_API_KEY')).rejects.toMatchObject({
      code: 'env_var_invalid',
    });
  });
});

describe('onboarding', () => {
  const onboardingBase = {
    provider: {
      preset_id: 'deepseek',
      name: 'DeepSeek',
      base_url: 'https://api.deepseek.com',
      models: ['deepseek-flash', { name: 'deepseek-v4-pro', thinking: { selected: 'off', levels: ['off', 'high'] } }],
      api_key: 'sk-onboarding-secret',
    },
    default: 'DeepSeek/deepseek-flash',
    api_key_storage: 'plain' as const,
    permission_mode: 'auto' as const,
  };

  it('writes models.json with plaintext key and returns only a masked snapshot', async () => {
    const service = createService();
    const result = await service.completeOnboarding(onboardingBase);
    expect(result.config.models?.providers[0]?.has_api_key).toBe(true);
    expect(result.config.models?.providers[0]?.api_key_masked).toBe(maskApiKey('sk-onboarding-secret'));
    expect(result.envVar).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('sk-onboarding-secret');
    const loaded = loadModels(service.paths);
    expect(loaded.valid).toBe(true);
    expect(loaded.models?.providers[0]?.api_key).toBe('sk-onboarding-secret');
    expect(loadSettings(service.paths).settings.permissionMode).toBe('auto');
    expect(service.needsOnboarding()).toBe(false);
    const snapshot = service.getSnapshot();
    expect(JSON.stringify(snapshot)).not.toContain('sk-onboarding-secret');
  });

  it('preserves submitted model parameter metadata in models.json and the snapshot', async () => {
    const service = createService();
    await service.completeOnboarding({
      ...onboardingBase,
      provider: {
        ...onboardingBase.provider,
        models: [
          {
            name: 'deepseek-flash',
            thinking: { selected: 'off', levels: ['off', 'high'] },
            context_window: 1_048_576,
            max_output_tokens: 393_216,
            supports_tools: true,
            supports_vision: true,
          },
          { name: 'deepseek-v4-pro' },
        ],
      },
    });
    const loaded = loadModels(service.paths);
    expect(loaded.models?.providers[0]?.models[0]).toMatchObject({
      name: 'deepseek-flash',
      context_window: 1_048_576,
      max_output_tokens: 393_216,
      supports_tools: true,
      supports_vision: true,
    });
    const viewModel = service.getSnapshot().models?.providers[0]?.models[0];
    expect(viewModel).toMatchObject({
      name: 'deepseek-flash',
      context_window: 1_048_576,
      max_output_tokens: 393_216,
    });
    expect(service.resolveModel()).toMatchObject({
      contextWindow: 1_048_576,
      maxOutputTokens: 393_216,
      supportsTools: true,
      supportsVision: true,
    });
  });

  it('stores env keys through env writer/registry and omits key from models.json', async () => {
    const writes: string[] = [];
    const service = createService({
      envWriter: {
        set(name, value) {
          writes.push(`${name}=${value}`);
        },
        remove() {
          // no-op for this test
        },
      },
    });
    const result = await service.completeOnboarding({
      ...onboardingBase,
      api_key_storage: 'env',
    });
    expect(result.envVar).toBe('CRA2_DEEPSEEK_API_KEY');
    expect(result.envPersisted).toBe(true);
    expect(result.config.models?.providers[0]?.has_api_key).toBe(true);
    expect(result.config.models?.providers[0]?.api_key_masked).toBe(maskApiKey('sk-onboarding-secret'));
    expect(JSON.stringify(result)).not.toContain('sk-onboarding-secret');
    expect(writes).toEqual(['CRA2_DEEPSEEK_API_KEY=sk-onboarding-secret']);
    const rawModels = readFileSync(service.paths.modelsPath, 'utf8');
    expect(rawModels).not.toContain('sk-onboarding-secret');
    const rawEnvVars = readFileSync(service.paths.envVarsPath, 'utf8');
    expect(rawEnvVars).not.toContain('sk-onboarding-secret');
    expect(service.listEnvVarRegistrations()[0]?.name).toBe('CRA2_DEEPSEEK_API_KEY');
    expect(service.resolveModel()?.apiKey).toBe('sk-onboarding-secret');
  });

  it('validates onboarding payloads and overwrite protection', async () => {
    const service = createService({
      env: { CRA2_DEEPSEEK_API_KEY: 'sk-existing-user' },
      envWriter: {
        set() {
          // recorded via env registry only
        },
        remove() {
          // no-op
        },
      },
    });
    await expect(
      service.completeOnboarding({ ...onboardingBase, api_key_storage: 'env' }),
    ).rejects.toMatchObject({ code: 'env_var_exists' });
    expect(existsSync(service.paths.modelsPath)).toBe(false);

    const forced = await service.completeOnboarding(
      { ...onboardingBase, api_key_storage: 'env' },
      { overwriteEnvVar: true },
    );
    expect(forced.config.models?.providers[0]?.has_api_key).toBe(true);
    expect(JSON.stringify(forced)).not.toContain('sk-onboarding-secret');

    await expect(
      service.completeOnboarding({ ...onboardingBase, provider: { ...onboardingBase.provider, api_key: '' } }),
    ).rejects.toMatchObject({ code: 'invalid_onboarding' });
    await expect(
      service.completeOnboarding({ ...onboardingBase, provider: { ...onboardingBase.provider, api_key: '   ' } }),
    ).rejects.toMatchObject({ code: 'invalid_onboarding' });
    await expect(
      service.completeOnboarding({ ...onboardingBase, default: 'DeepSeek/missing' }),
    ).rejects.toMatchObject({ code: 'invalid_onboarding' });
  });

  it('rejects env-storage onboarding when no env writer is injected', async () => {
    const service = createService();
    await expect(
      service.completeOnboarding({ ...onboardingBase, api_key_storage: 'env' }),
    ).rejects.toMatchObject({ code: 'env_var_invalid' });
    expect(existsSync(service.paths.modelsPath)).toBe(false);
    expect(existsSync(service.paths.envVarsPath)).toBe(false);
  });
});

describe('legacy ~/.cra read-only import', () => {
  it('imports old models.json without modifying the legacy file', () => {
    const homeDir = tempDir('cra2-home-');
    const legacyHome = path.join(homeDir, '.cra');
    const service = createService({ homeDir, legacyHome });
    // Ensure legacy dir exists.
    mkdirSync(legacyHome, { recursive: true });
    const legacyContent = JSON.stringify({
      providers: [
        {
          name: 'DeepSeek',
          base_url: 'https://api.deepseek.com',
          api_key: 'sk-legacy-imported',
          models: ['deepseek-flash'],
        },
      ],
    });
    writeFileSync(path.join(legacyHome, 'models.json'), legacyContent, 'utf8');

    const result = service.importLegacy();
    expect(result.status).toBe('imported');
    expect(result.models?.default).toBe('DeepSeek/deepseek-flash');
    expect(service.resolveModel()?.apiKey).toBe('sk-legacy-imported');
    expect(readFileSync(path.join(legacyHome, 'models.json'), 'utf8')).toBe(legacyContent);
    expect(loadModels(service.paths).models?.providers[0]?.api_key).toBe('sk-legacy-imported');
  });

  it('does not overwrite existing config unless overwrite is requested', () => {
    const homeDir = tempDir('cra2-home-');
    const legacyHome = path.join(homeDir, '.cra');
    const service = createService({ homeDir, legacyHome });
    // Create legacy file via fs directly.
    mkdirSync(legacyHome, { recursive: true });
    writeFileSync(
      path.join(legacyHome, 'models.json'),
      JSON.stringify({
        default: 'Legacy/model-a',
        providers: [
          { name: 'Legacy', base_url: 'https://legacy.test', api_key: 'sk-legacy', models: ['model-a'] },
        ],
      }),
      'utf8',
    );
    service.writeModels(baseModels);
    const before = readFileSync(service.paths.modelsPath, 'utf8');
    expect(service.importLegacy().status).toBe('exists');
    expect(readFileSync(service.paths.modelsPath, 'utf8')).toBe(before);

    const overwritten = service.importLegacy({ overwrite: true });
    expect(overwritten.status).toBe('imported');
    expect(loadModels(service.paths).models?.default).toBe('Legacy/model-a');
    expect(readFileSync(`${service.paths.modelsPath}.bak`, 'utf8')).toBe(before);
  });

  it('drops unknown legacy fields before strict validation', () => {
    const homeDir = tempDir('cra2-home-');
    const legacyHome = path.join(homeDir, '.cra');
    const service = createService({ homeDir, legacyHome });
    mkdirSync(legacyHome, { recursive: true });
    writeFileSync(
      path.join(legacyHome, 'models.json'),
      JSON.stringify({
        default: 'Legacy/model-a',
        legacyFlag: true,
        providers: [
          {
            name: 'Legacy',
            base_url: 'https://legacy.test',
            api_key: 'sk-legacy',
            deprecated: 'yes',
            models: [{ name: 'model-a', legacyNote: 'x' }],
          },
        ],
      }),
      'utf8',
    );
    const result = service.importLegacy();
    expect(result.status).toBe('imported');
    expect(loadModels(service.paths).models?.providers[0]?.models).toEqual([{ name: 'model-a' }]);
  });

  it('handles missing and invalid legacy files', () => {
    const missing = createService();
    expect(missing.importLegacy().status).toBe('not_found');

    const homeDir = tempDir('cra2-home-');
    const legacyHome = path.join(homeDir, '.cra');
    const service = createService({ homeDir, legacyHome });
    mkdirSync(legacyHome, { recursive: true });
    writeFileSync(path.join(legacyHome, 'models.json'), '{bad json', 'utf8');
    expect(service.importLegacy().status).toBe('invalid');
    expect(existsSync(service.paths.modelsPath)).toBe(false);
  });
});

describe('config snapshot and writeConfig', () => {
  it('validates and writes settings + models atomically at request level', () => {
    const service = createService();
    const snapshot = service.writeConfig({
      settings: { permissionMode: 'full' },
      models: {
        default: 'DeepSeek/deepseek-flash',
        providers: [
          {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            api_key: 'sk-written-via-config',
            models: ['deepseek-flash'],
          },
        ],
      },
    });
    expect(snapshot.settings.permissionMode).toBe('full');
    expect(snapshot.models?.providers[0]?.api_key_masked).not.toContain('sk-written-via-config');
    expect(snapshot.needs_onboarding).toBe(false);

    const before = readFileSync(service.paths.modelsPath, 'utf8');
    expect(() =>
      service.writeConfig({
        settings: { permissionMode: 'auto' },
        models: {
          default: 'DeepSeek/deepseek-flash',
          providers: [
            {
              name: 'DeepSeek',
              base_url: 'https://api.deepseek.com',
              api_key: '',
              models: ['deepseek-flash'],
            },
          ],
        },
      }),
    ).toThrowError(ConfigError);
    // Validation happens before any write; neither file changed.
    expect(readFileSync(service.paths.modelsPath, 'utf8')).toBe(before);
    expect(loadSettings(service.paths).settings.permissionMode).toBe('full');

    expect(() => service.writeConfig({})).toThrowError(ConfigError);
  });

  it('merges partial settings updates in writeConfig instead of resetting defaults', () => {
    const service = createService();
    service.writeSettings({ permissionMode: 'auto', command: { timeoutMs: 5000 } });
    const snapshot = service.writeConfig({ settings: { permissionMode: 'full' } });
    expect(snapshot.settings.permissionMode).toBe('full');
    expect(snapshot.settings.command.timeoutMs).toBe(5000);
  });

  it('keeps CRA2_EXEC_TIMEOUT effective after saving an unrelated setting via sparse write', () => {
    const service = createService({ env: { CRA2_EXEC_TIMEOUT: '30' } });
    expect(existsSync(service.paths.settingsPath)).toBe(false);
    const snapshot = service.getSnapshot();
    expect(snapshot.settings.command.timeoutMs).toBe(120_000);
    expect(service.getExecTimeoutSeconds()).toBe(30);
    expect(service.getExplicitCommandTimeoutMs()).toBeUndefined();

    // Sparse write as produced by the Web settings diff: only changed fields.
    service.writeConfig({ settings: { permissionMode: 'auto' } });
    const raw = JSON.parse(readFileSync(service.paths.settingsPath, 'utf8')) as Record<string, unknown>;
    expect(raw).toEqual({ permissionMode: 'auto' });
    expect('command' in raw).toBe(false);
    expect(service.getExplicitCommandTimeoutMs()).toBeUndefined();
    expect(service.getExecTimeoutSeconds()).toBe(30);
    expect(
      resolveCommandTimeoutMs({
        execTimeoutSeconds: service.getExecTimeoutSeconds(),
      }),
    ).toBe(30_000);

    // Explicit command.timeoutMs persists and takes precedence over the env var.
    service.writeConfig({ settings: { command: { timeoutMs: 45_000 } } });
    const updated = JSON.parse(readFileSync(service.paths.settingsPath, 'utf8')) as {
      permissionMode?: string;
      command?: { timeoutMs?: number };
    };
    expect(updated.permissionMode).toBe('auto');
    expect(updated.command).toEqual({ timeoutMs: 45_000 });
    expect(service.getExplicitCommandTimeoutMs()).toBe(45_000);
    expect(
      resolveCommandTimeoutMs({
        settingsTimeoutMs: service.getExplicitCommandTimeoutMs(),
        execTimeoutSeconds: service.getExecTimeoutSeconds(),
      }),
    ).toBe(45_000);
  });

  it('exposes parsed ResolvedModel shape without exposing key in snapshot', () => {
    const service = createService();
    service.writeModels(baseModels);
    const resolved: ResolvedModel | null = service.resolveModel();
    expect(resolved?.apiKey).toBe('sk-inline-key-1234');
    expect(service.getSnapshot().models?.providers[0]?.api_key_masked).toBe('sk-***1234');
  });
});
