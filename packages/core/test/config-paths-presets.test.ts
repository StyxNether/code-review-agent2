import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { ProviderPresetSchema } from '@cra2/protocol';
import {
  ConfigError,
  PROVIDER_PRESETS,
  findPreset,
  findPresetModel,
  legacyProviderEnvVar,
  maskApiKey,
  maskSecretsInText,
  providerEnvVar,
  providerEnvVarChain,
  providerEnvStem,
  resolveConfigPaths,
} from '../src/index.js';

describe('config paths and env resolution', () => {
  it('uses CRA2_HOME when set and derives all config file paths', () => {
    const paths = resolveConfigPaths({
      env: { CRA2_HOME: '  /tmp/custom-cra2  ', HOME: '/home/tester' },
    });
    const expectedAppHome = path.resolve('/tmp/custom-cra2');
    expect(paths.appHome).toBe(expectedAppHome);
    expect(paths.dataDir).toBe(expectedAppHome);
    expect(paths.modelsPath).toBe(path.join(expectedAppHome, 'models.json'));
    expect(paths.settingsPath).toBe(path.join(expectedAppHome, 'settings.json'));
    expect(paths.envVarsPath).toBe(path.join(expectedAppHome, 'env-vars.json'));
    expect(paths.legacyHome).toBe(path.resolve('/home/tester/.cra'));
  });

  it('falls back to <home>/.cra2 using injected HOME/USERPROFILE', () => {
    const fromHome = resolveConfigPaths({ env: { HOME: '/home/u' } });
    expect(fromHome.appHome).toBe(path.resolve('/home/u/.cra2'));
    const fromProfile = resolveConfigPaths({ env: { USERPROFILE: '/users/u' } });
    expect(fromProfile.appHome).toBe(path.resolve('/users/u/.cra2'));
    const explicitHomeDir = resolveConfigPaths({
      env: {},
      homeDir: '/injected/home',
      legacyHome: '/injected/legacy',
    });
    expect(explicitHomeDir.appHome).toBe(path.resolve('/injected/home/.cra2'));
    expect(explicitHomeDir.legacyHome).toBe(path.resolve('/injected/legacy'));
  });

  it('supports custom env prefixes and derives legacy prefix by stripping trailing 2', () => {
    const paths = resolveConfigPaths({ env: { CRW2_HOME: '/tmp/crw2' }, envPrefix: 'CRW2' });
    expect(paths.appHome).toBe(path.resolve('/tmp/crw2'));
    expect(legacyProviderEnvVar('DeepSeek', 'CRW2')).toBe('CRW_DEEPSEEK_API_KEY');
    const fallback = resolveConfigPaths({ env: { HOME: '/home/u' }, envPrefix: 'CRW2' });
    expect(fallback.appHome).toBe(path.resolve('/home/u/.crw2'));
  });

  it('throws ConfigError when neither home override nor home directory is available', () => {
    expect(() => resolveConfigPaths({ env: {} })).toThrowError(ConfigError);
  });
});

describe('provider env var naming', () => {
  it('uses historical preset env vars under the CRA2 prefix', () => {
    expect(providerEnvVar('DeepSeek')).toBe('CRA2_DEEPSEEK_API_KEY');
    expect(providerEnvVar('Kimi')).toBe('CRA2_MOONSHOT_API_KEY');
    expect(providerEnvVar('OpenAI')).toBe('CRA2_OPENAI_API_KEY');
    expect(providerEnvVar('阿里云百炼')).toBe('CRA2_DASHSCOPE_API_KEY');
    expect(providerEnvVar('Z.ai Coding')).toBe('CRA2_ZAI_API_KEY');
    expect(providerEnvVar('Z.ai API')).toBe('CRA2_ZAI_API_KEY');
    expect(providerEnvVar('BigModel Coding')).toBe('CRA2_ZHIPUAI_API_KEY');
    expect(providerEnvVar('BigModel API')).toBe('CRA2_ZHIPUAI_API_KEY');
    expect(legacyProviderEnvVar('DeepSeek')).toBe('CRA_DEEPSEEK_API_KEY');
    expect(providerEnvVarChain('DeepSeek')).toEqual([
      'CRA2_DEEPSEEK_API_KEY',
      'CRA_DEEPSEEK_API_KEY',
    ]);
  });

  it('normalizes custom provider names and hashes empty stems deterministically', () => {
    expect(providerEnvVar('My Provider-1')).toBe('CRA2_MY_PROVIDER_1_API_KEY');
    expect(providerEnvVar('a/b c')).toBe('CRA2_A_B_C_API_KEY');
    expect(providerEnvVar('My阿里Provider')).toBe('CRA2_MYPROVIDER_API_KEY');
    const chineseStem = providerEnvStem('阿里云');
    const otherChineseStem = providerEnvStem('我的供应商');
    expect(providerEnvStem('阿里云')).toBe(providerEnvStem('阿里云'));
    expect(chineseStem).toMatch(/^[0-9A-F]{8}$/);
    expect(otherChineseStem).toMatch(/^[0-9A-F]{8}$/);
    expect(chineseStem).not.toBe(otherChineseStem);
    expect(providerEnvVar('我的供应商')).toMatch(/^CRA2_[0-9A-F]{8}_API_KEY$/);
  });
});

describe('provider presets', () => {
  it('contains the built-in presets and validates against the protocol schema', () => {
    expect(PROVIDER_PRESETS).toHaveLength(9);
    expect(PROVIDER_PRESETS.map((preset) => preset.name)).toEqual([
      'DeepSeek',
      'Kimi',
      'OpenAI',
      '阿里云百炼',
      'Z.ai Coding',
      'Z.ai API',
      'BigModel Coding',
      'BigModel API',
      'OpenRouter',
    ]);
    for (const preset of PROVIDER_PRESETS) {
      expect(ProviderPresetSchema.safeParse(preset).success).toBe(true);
      expect(preset.base_url.startsWith('https://')).toBe(true);
      expect(preset.env_var).toBe(providerEnvVar(preset.name));
      expect(findPreset(preset.id)).toBe(preset);
      expect(findPreset(preset.name)).toBe(preset);
      expect(preset.description).toBeTruthy();
      expect(preset.api_key_url).toMatch(/^https:\/\//);
    }
    expect(findPreset('deepseek')?.base_url).toBe('https://api.deepseek.com');
    expect(findPreset('kimi')?.base_url).toBe('https://api.moonshot.cn/v1');
    expect(findPreset('openai')?.base_url).toBe('https://api.openai.com/v1');
    expect(findPreset('dashscope')?.base_url).toBe(
      'https://dashscope.aliyuncs.com/compatible-mode/v1',
    );
    expect(findPreset('zai-coding')?.base_url).toBe('https://api.z.ai/api/coding/paas/v4');
    expect(findPreset('zai-api')?.base_url).toBe('https://api.z.ai/api/paas/v4');
    expect(findPreset('bigmodel-coding')?.base_url).toBe(
      'https://open.bigmodel.cn/api/coding/paas/v4',
    );
    expect(findPreset('bigmodel-api')?.base_url).toBe('https://open.bigmodel.cn/api/paas/v4');
    expect(findPreset('openrouter')?.base_url).toBe('https://openrouter.ai/api/v1');
    expect(providerEnvVar('OpenRouter')).toBe('CRA2_OPENROUTER_API_KEY');
  });

  it('carries classic model metadata hints (context/output/capabilities)', () => {
    const deepseekFlash = findPresetModel('deepseek', 'deepseek-flash');
    expect(deepseekFlash).toMatchObject({
      context_window: 1_048_576,
      max_output_tokens: 393_216,
      supports_tools: true,
      supports_vision: true,
    });
    const openrouterClaude = findPresetModel('openrouter', 'anthropic/claude-sonnet-5.5');
    expect(openrouterClaude).toMatchObject({
      context_window: 1_000_000,
      max_output_tokens: 128_000,
      supports_tools: true,
    });
    for (const preset of PROVIDER_PRESETS) {
      for (const model of preset.models) {
        for (const value of [model.context_window, model.max_output_tokens]) {
          if (value !== undefined) {
            expect(Number.isInteger(value)).toBe(true);
            expect(value).toBeGreaterThan(0);
          }
        }
        if (model.supports_tools !== undefined) expect(typeof model.supports_tools).toBe('boolean');
        if (model.supports_vision !== undefined) expect(typeof model.supports_vision).toBe('boolean');
      }
    }
  });

  it('prefills thinking levels matching each provider capability', () => {
    const deepseek = findPreset('deepseek');
    expect(deepseek?.models.map((model) => model.name)).toEqual(['deepseek-flash', 'deepseek-v4-pro']);
    for (const model of deepseek?.models ?? []) {
      expect(model.thinking?.selected).toBe('off');
      expect(model.thinking?.levels).toContain('off');
    }

    const kimi = findPreset('kimi');
    const k26 = kimi?.models.find((model) => model.name === 'kimi-k2.6');
    const k3 = kimi?.models.find((model) => model.name === 'kimi-k3');
    expect(k26?.thinking).toEqual({ selected: 'off', levels: ['off', 'on'] });
    expect(k3?.thinking?.levels).not.toContain('off');
    expect(k3?.thinking?.levels).toEqual(expect.arrayContaining(['low', 'high']));
    expect(k3?.thinking_note).toContain('不可关闭');

    const openai = findPreset('openai');
    const gpt5 = openai?.models.find((model) => model.name === 'gpt-5');
    expect(gpt5?.thinking?.selected).toBe('none');
    expect(gpt5?.thinking?.levels).toContain('none');
    for (const id of ['o3', 'o4-mini']) {
      const oModel = openai?.models.find((model) => model.name === id);
      expect(oModel?.thinking?.selected).toBe('medium');
      expect(oModel?.thinking?.levels).not.toContain('none');
      expect(oModel?.thinking_note).toContain('none');
    }

    const dashscope = findPreset('dashscope');
    for (const model of dashscope?.models ?? []) {
      expect(model.thinking?.selected).toBe('enable-off');
      expect(model.thinking?.levels).toEqual(['enabled', 'enable-off']);
    }

    for (const id of ['zai-coding', 'zai-api', 'bigmodel-coding', 'bigmodel-api']) {
      const preset = findPreset(id);
      expect(preset?.thinking_note).toContain('不可关闭');
      for (const model of preset?.models ?? []) {
        expect(model.thinking).toBeUndefined();
        expect(model.thinking_note).toContain('不可关闭');
      }
    }
  });
});

describe('API key masking', () => {
  it('masks keys while keeping a small hint', () => {
    expect(maskApiKey('sk-abcdefgh1234')).toBe('sk-***1234');
    expect(maskApiKey('plainkey123456')).toBe('pla***3456');
    expect(maskApiKey('short')).toBe('***');
    expect(maskApiKey('')).toBe('');
    expect(maskApiKey('  sk-spaced-9876  ')).toBe('sk-***9876');
  });

  it('redacts sk-tokens and explicit secrets from text', () => {
    const text = 'Auth failed for sk-abc123456789 and custom-secret-value-42';
    const masked = maskSecretsInText(text, ['custom-secret-value-42']);
    expect(masked).not.toContain('sk-abc123456789');
    expect(masked).not.toContain('custom-secret-value-42');
    expect(masked).toContain('sk-***');
  });
});
