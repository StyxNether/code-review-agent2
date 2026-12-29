import { describe, expect, it } from 'vitest';
import type { ProviderPreset } from '@cra2/protocol';
import {
  expandShorthandDraft,
  formatTokenCount,
  mergeProviderModels,
  modelDraftFromEntry,
  modelEntryFromDraft,
  modelEntryFromPresetModel,
  parseLevelsInput,
  presetModelDrafts,
  presetModelsToEntries,
  removeModelDraftsByName,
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

  it('round-trips drafts and string shorthand entries', () => {
    expect(modelDraftFromEntry('plain-model')).toEqual({
      name: 'plain-model',
      shorthand: true,
      temperature: '',
      contextWindow: '',
      maxOutputTokens: '',
      supportsTools: true,
      supportsVision: false,
      thinking: null,
    });
    expect(modelEntryFromDraft(modelDraftFromEntry('plain-model'))).toBe('plain-model');
    const draft = modelDraftFromEntry({
      name: 'm',
      temperature: 0.3,
      context_window: 128000,
      max_output_tokens: 8192,
      supports_tools: false,
      supports_vision: true,
      thinking: { selected: 'off', levels: ['off', 'low'] },
    });
    expect(draft.shorthand).toBe(false);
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
    const typingEntry = modelEntryFromDraft(typingDraft);
    expect(typeof typingEntry).toBe('object');
    expect(typeof typingEntry === 'object' ? typingEntry.thinking : undefined).toEqual({
      selected: 'off',
      levels: ['off', 'high'],
    });
    const extendedEntry = modelEntryFromDraft({
      ...draft,
      thinking: { selected: 'off', levelsText: 'off, high, max' },
    });
    expect(typeof extendedEntry === 'object' ? extendedEntry.thinking : undefined).toEqual({
      selected: 'off',
      levels: ['off', 'high', 'max'],
    });
  });

  it('validates model parameters with readable errors', () => {
    const base = { ...modelDraftFromEntry('m'), shorthand: false };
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

  it('merges provider model ids without deleting or rewriting existing drafts', () => {
    const existing = [
      modelDraftFromEntry({
        name: 'deepseek-flash',
        context_window: 1_048_576,
        max_output_tokens: 393_216,
        thinking: { selected: 'off', levels: ['off', 'high'] },
      }),
      modelDraftFromEntry('local-only'),
    ];
    const before = JSON.stringify(existing);
    const result = mergeProviderModels(existing, [
      'deepseek-flash',
      'deepseek-chat',
      'deepseek-chat',
      ' deepseek-reasoner ',
      'local-only',
      '',
      '   ',
    ]);
    expect(result.added).toEqual(['deepseek-chat', 'deepseek-reasoner']);
    expect(result.models).toHaveLength(4);
    expect(result.models[0]).toEqual(existing[0]);
    expect(result.models[1]).toEqual(existing[1]);
    const addedDraft = result.models[2]!;
    expect(addedDraft).toEqual(modelDraftFromEntry('deepseek-chat'));
    expect(addedDraft.shorthand).toBe(true);
    expect(addedDraft.temperature).toBe('');
    expect(addedDraft.contextWindow).toBe('');
    expect(addedDraft.thinking).toBeNull();
    expect(modelEntryFromDraft(addedDraft)).toBe('deepseek-chat');
    expect(modelEntryFromDraft(result.models[3]!)).toBe('deepseek-reasoner');
    expect(JSON.stringify(existing)).toBe(before);
    expect(existing).toHaveLength(2);

    const unchanged = mergeProviderModels(existing, ['deepseek-flash', 'local-only']);
    expect(unchanged.added).toEqual([]);
    expect(unchanged.models).toEqual(existing);
  });

  it('removes only the named drafts when undoing a merge', () => {
    const existing = [
      modelDraftFromEntry('keep-me'),
      modelDraftFromEntry('added-one'),
      modelDraftFromEntry('added-two'),
    ];
    const remaining = removeModelDraftsByName(existing, ['added-one', ' keep-me ']);
    expect(remaining.map((model) => model.name)).toEqual(['added-two']);
  });

  it('materializes inherited preset hints when editing a shorthand entry', () => {
    const shorthand = modelDraftFromEntry('demo-chat');
    expect(shorthand.shorthand).toBe(true);
    const expanded = expandShorthandDraft(shorthand, preset.models[0]);
    expect(expanded).toEqual({
      name: 'demo-chat',
      shorthand: false,
      temperature: '',
      contextWindow: '1000000',
      maxOutputTokens: '65536',
      supportsTools: true,
      supportsVision: true,
      thinking: { selected: 'high', levelsText: 'off, high' },
    });
    // Editing one param afterwards must keep the other inherited preset hints.
    expect(modelEntryFromDraft({ ...expanded, supportsVision: false })).toEqual({
      name: 'demo-chat',
      context_window: 1_000_000,
      max_output_tokens: 65_536,
      supports_tools: true,
      supports_vision: false,
      thinking: { selected: 'high', levels: ['off', 'high'] },
    });

    // Without a matching preset, no metadata is invented.
    expect(expandShorthandDraft(modelDraftFromEntry('custom-model'))).toEqual({
      name: 'custom-model',
      shorthand: false,
      temperature: '',
      contextWindow: '',
      maxOutputTokens: '',
      supportsTools: true,
      supportsVision: false,
      thinking: null,
    });
    // Already-explicit drafts are copied as-is.
    const explicit = modelDraftFromEntry({ name: 'm', context_window: 128000 });
    const copied = expandShorthandDraft(explicit, preset.models[0]);
    expect(copied).toEqual(explicit);
    expect(copied).not.toBe(explicit);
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
