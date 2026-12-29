import { describe, expect, it } from 'vitest';
import type { ProviderPreset } from '@cra2/protocol';
import {
  formatTokenCount,
  modelDraftFromEntry,
  modelEntryFromDraft,
  modelEntryFromPresetModel,
  parseLevelsInput,
  presetModelDrafts,
  presetModelsToEntries,
} from '../src/model-drafts';

const preset: ProviderPreset = {
  id: 'demo',
  name: 'Demo',
  base_url: 'https://api.demo.test/v1',
  env_var: 'CRA2_DEMO_API_KEY',
  description: 'Demo provider',
  api_key_url: 'https://api.demo.test/keys',
  models: [
    {
      name: 'demo-chat',
      thinking: { selected: 'high', levels: ['off', 'high'] },
      context_window: 1_000_000,
      max_output_tokens: 65_536,
      supports_tools: true,
      supports_vision: true,
    },
    { name: 'demo-mini' },
  ],
};

describe('model drafts', () => {
  it('converts preset models with metadata into stored entries and drafts', () => {
    const entries = presetModelsToEntries(preset);
    expect(entries[0]).toEqual({
      name: 'demo-chat',
      thinking: { selected: 'high', levels: ['off', 'high'] },
      context_window: 1_000_000,
      max_output_tokens: 65_536,
      supports_tools: true,
      supports_vision: true,
    });
    expect(entries[1]).toEqual({ name: 'demo-mini' });
    const drafts = presetModelDrafts(preset);
    expect(drafts[0]).toMatchObject({
      name: 'demo-chat',
      contextWindow: '1000000',
      maxOutputTokens: '65536',
      supportsTools: true,
      supportsVision: true,
      thinking: { selected: 'high', levelsText: 'off, high' },
    });
  });

  it('round-trips drafts and string entries', () => {
    expect(modelDraftFromEntry('plain-model')).toEqual({
      name: 'plain-model',
      temperature: '',
      contextWindow: '',
      maxOutputTokens: '',
      supportsTools: true,
      supportsVision: false,
      thinking: null,
    });
    const draft = modelDraftFromEntry({
      name: 'm',
      temperature: 0.3,
      context_window: 128000,
      max_output_tokens: 8192,
      supports_tools: false,
      supports_vision: true,
      thinking: { selected: 'off', levels: ['off', 'low'] },
    });
    expect(modelEntryFromDraft(draft)).toEqual({
      name: 'm',
      temperature: 0.3,
      context_window: 128000,
      max_output_tokens: 8192,
      supports_tools: false,
      supports_vision: true,
      thinking: { selected: 'off', levels: ['off', 'low'] },
    });
  });

  it('keeps raw levels text while typing and parses it only on conversion', () => {
    const draft = modelDraftFromEntry({
      name: 'm',
      thinking: { selected: 'off', levels: ['off', 'high'] },
    });
    expect(draft.thinking?.levelsText).toBe('off, high');
    // Simulate typing a separator + a new level in the controlled input.
    const typingDraft = {
      ...draft,
      thinking: { selected: 'off', levelsText: 'off, high, ' },
    };
    expect(modelEntryFromDraft(typingDraft).thinking).toEqual({
      selected: 'off',
      levels: ['off', 'high'],
    });
    expect(
      modelEntryFromDraft({
        ...draft,
        thinking: { selected: 'off', levelsText: 'off, high, max' },
      }).thinking,
    ).toEqual({ selected: 'off', levels: ['off', 'high', 'max'] });
  });

  it('validates model parameters with readable errors', () => {
    const base = modelDraftFromEntry('m');
    expect(() => modelEntryFromDraft({ ...base, name: '  ' })).toThrowError('模型名称不能为空');
    expect(() => modelEntryFromDraft({ ...base, temperature: '3' })).toThrowError('temperature');
    expect(() => modelEntryFromDraft({ ...base, temperature: 'abc' })).toThrowError('temperature');
    expect(() => modelEntryFromDraft({ ...base, contextWindow: '1.5' })).toThrowError('上下文窗口');
    expect(() => modelEntryFromDraft({ ...base, maxOutputTokens: '0' })).toThrowError('最大输出');
    expect(() =>
      modelEntryFromDraft({ ...base, thinking: { selected: 'low', levelsText: '' } }),
    ).toThrowError('levels 至少需要一个值');
    expect(() =>
      modelEntryFromDraft({ ...base, thinking: { selected: 'low', levelsText: 'off, high' } }),
    ).toThrowError('selected 必须是');
    expect(() =>
      modelEntryFromDraft({ ...base, thinking: { selected: 'off', levelsText: 'off, off' } }),
    ).toThrowError('不能重复');
  });

  it('converts preset entries directly and formats token counts', () => {
    expect(modelEntryFromPresetModel({ name: 'm', temperature: 0.2 })).toEqual({
      name: 'm',
      temperature: 0.2,
    });
    expect(formatTokenCount(undefined)).toBe('—');
    expect(formatTokenCount(512)).toBe('512 tokens');
    expect(formatTokenCount(131_072)).toBe('131K tokens');
    expect(formatTokenCount(1_048_576)).toBe('1.05M tokens');
    expect(formatTokenCount(1_000_000)).toBe('1M tokens');
    expect(parseLevelsInput(' off, low，high\nmax ')).toEqual(['off', 'low', 'high', 'max']);
  });
});
