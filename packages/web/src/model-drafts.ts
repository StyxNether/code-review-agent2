import type { ModelEntry, ProviderPreset, ProviderPresetModel } from '@cra2/protocol';

/** Editable thinking configuration in the settings form. */
export interface ThinkingDraft {
  selected: string;
  /** Raw comma/newline separated levels text; parsed on save so typing stays fluid. */
  levelsText: string;
}

/** Flat, form-friendly representation of a configured model entry. */
export interface ModelDraft {
  name: string;
  /** True while the entry is stored as a string shorthand (inherits preset hints; no explicit params). */
  shorthand: boolean;
  temperature: string;
  contextWindow: string;
  maxOutputTokens: string;
  supportsTools: boolean;
  supportsVision: boolean;
  thinking: ThinkingDraft | null;
}

/** Converts a stored model entry (string or object) into an editable draft. */
export function modelDraftFromEntry(entry: ModelEntry): ModelDraft {
  if (typeof entry === 'string') {
    return {
      name: entry,
      shorthand: true,
      temperature: '',
      contextWindow: '',
      maxOutputTokens: '',
      supportsTools: true,
      supportsVision: false,
      thinking: null,
    };
  }
  return {
    name: entry.name,
    shorthand: false,
    temperature: entry.temperature !== undefined ? String(entry.temperature) : '',
    contextWindow: entry.context_window !== undefined ? String(entry.context_window) : '',
    maxOutputTokens: entry.max_output_tokens !== undefined ? String(entry.max_output_tokens) : '',
    supportsTools: entry.supports_tools ?? true,
    supportsVision: entry.supports_vision ?? false,
    thinking:
      entry.thinking !== undefined
        ? { selected: entry.thinking.selected, levelsText: entry.thinking.levels.join(', ') }
        : null,
  };
}

/** Converts a flat draft back into the protocol model entry shape. */
export function modelEntryFromDraft(draft: ModelDraft): ModelEntry {
  const name = draft.name.trim();
  if (name === '') {
    throw new Error('模型名称不能为空');
  }
  if (draft.shorthand) {
    return name;
  }
  const parseOptionalNumber = (
    raw: string,
    label: string,
    options: { integer: boolean; min: number; max: number },
  ): number | undefined => {
    const trimmed = raw.trim();
    if (trimmed === '') return undefined;
    const value = Number(trimmed);
    if (!Number.isFinite(value) || value < options.min || value > options.max || (options.integer && !Number.isInteger(value))) {
      throw new Error(`${label}必须是 ${options.min}–${options.max} 的${options.integer ? '整数' : '数字'}`);
    }
    return value;
  };
  const temperature = parseOptionalNumber(draft.temperature, 'temperature', {
    integer: false,
    min: 0,
    max: 2,
  });
  const contextWindow = parseOptionalNumber(draft.contextWindow, '上下文窗口', {
    integer: true,
    min: 1,
    max: 100_000_000,
  });
  const maxOutputTokens = parseOptionalNumber(draft.maxOutputTokens, '最大输出 tokens', {
    integer: true,
    min: 1,
    max: 100_000_000,
  });
  let thinking: { selected: string; levels: string[] } | undefined;
  if (draft.thinking !== null) {
    const selected = draft.thinking.selected.trim();
    const levels = parseLevelsInput(draft.thinking.levelsText);
    if (selected === '') {
      throw new Error(`模型 ${name} 的思考挡位 selected 不能为空`);
    }
    if (levels.length === 0) {
      throw new Error(`模型 ${name} 的思考挡位 levels 至少需要一个值`);
    }
    if (new Set(levels).size !== levels.length) {
      throw new Error(`模型 ${name} 的思考挡位 levels 不能重复`);
    }
    if (selected !== 'off' && !levels.includes(selected)) {
      throw new Error(`模型 ${name} 的思考挡位 selected 必须是 "off" 或 levels 之一`);
    }
    thinking = { selected, levels };
  }
  return {
    name,
    ...(temperature !== undefined ? { temperature } : {}),
    ...(contextWindow !== undefined ? { context_window: contextWindow } : {}),
    ...(maxOutputTokens !== undefined ? { max_output_tokens: maxOutputTokens } : {}),
    supports_tools: draft.supportsTools,
    supports_vision: draft.supportsVision,
    ...(thinking !== undefined ? { thinking } : {}),
  };
}

/**
 * Materializes a string-shorthand draft into an explicit object draft when a
 * parameter is edited. Preset hints inherited by the shorthand (thinking,
 * temperature, context window, output cap, capability flags) are copied into
 * the object so saving does not silently drop them.
 */
export function expandShorthandDraft(
  draft: ModelDraft,
  presetModel?: ProviderPresetModel,
): ModelDraft {
  if (!draft.shorthand) {
    return { ...draft, thinking: draft.thinking !== null ? { ...draft.thinking } : null };
  }
  const temperature =
    draft.temperature !== ''
      ? draft.temperature
      : presetModel?.temperature !== undefined
        ? String(presetModel.temperature)
        : '';
  const contextWindow =
    draft.contextWindow !== ''
      ? draft.contextWindow
      : presetModel?.context_window !== undefined
        ? String(presetModel.context_window)
        : '';
  const maxOutputTokens =
    draft.maxOutputTokens !== ''
      ? draft.maxOutputTokens
      : presetModel?.max_output_tokens !== undefined
        ? String(presetModel.max_output_tokens)
        : '';
  return {
    name: draft.name,
    shorthand: false,
    temperature,
    contextWindow,
    maxOutputTokens,
    supportsTools: presetModel?.supports_tools ?? draft.supportsTools,
    supportsVision: presetModel?.supports_vision ?? draft.supportsVision,
    thinking:
      draft.thinking !== null
        ? { ...draft.thinking }
        : presetModel?.thinking !== undefined
          ? {
              selected: presetModel.thinking.selected,
              levelsText: presetModel.thinking.levels.join(', '),
            }
          : null,
  };
}

/** Converts a preset model (with metadata hints) into a stored model entry. */
export function modelEntryFromPresetModel(model: ProviderPresetModel): Exclude<ModelEntry, string> {
  return {
    name: model.name,
    ...(model.thinking !== undefined
      ? { thinking: { selected: model.thinking.selected, levels: [...model.thinking.levels] } }
      : {}),
    ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
    ...(model.context_window !== undefined ? { context_window: model.context_window } : {}),
    ...(model.max_output_tokens !== undefined ? { max_output_tokens: model.max_output_tokens } : {}),
    ...(model.supports_tools !== undefined ? { supports_tools: model.supports_tools } : {}),
    ...(model.supports_vision !== undefined ? { supports_vision: model.supports_vision } : {}),
  };
}

/** Converts all models of a provider preset into stored model entries. */
export function presetModelsToEntries(preset: ProviderPreset): Exclude<ModelEntry, string>[] {
  return preset.models.map((model) => modelEntryFromPresetModel(model));
}

/** Builds an editable provider draft from a preset; returns entries for form state. */
export function presetModelDrafts(preset: ProviderPreset): ModelDraft[] {
  return presetModelsToEntries(preset).map((entry) => modelDraftFromEntry(entry));
}

/** Compact token count label for metadata chips (keeps exact value in title). */
export function formatTokenCount(value: number | undefined): string {
  if (value === undefined) return '—';
  if (value >= 1_000_000) {
    const millions = value / 1_000_000;
    return `${millions.toFixed(2).replace(/\.?0+$/, '')}M tokens`;
  }
  if (value >= 100_000) {
    return `${String(Math.round(value / 1_000))}K tokens`;
  }
  if (value >= 1_000) {
    const thousands = value / 1_000;
    return `${thousands.toFixed(1).replace(/\.0$/, '')}K tokens`;
  }
  return `${String(value)} tokens`;
}

/** Splits comma/newline separated levels input into trimmed values. */
export function parseLevelsInput(raw: string): string[] {
  return raw
    .split(/[,\n，]+/)
    .map((level) => level.trim())
    .filter((level) => level !== '');
}

export interface ProviderModelsMergeResult {
  models: ModelDraft[];
  added: string[];
}

/**
 * Merges provider-fetched model ids into existing drafts without deleting or
 * rewriting local entries: existing models keep their order and parameters,
 * missing ids are appended as string-shorthand entries (no preset params are
 * copied or overwritten). The input array is not mutated.
 */
export function mergeProviderModels(
  existing: readonly ModelDraft[],
  fetched: readonly string[],
): ProviderModelsMergeResult {
  const seen = new Set(
    existing.map((model) => model.name.trim()).filter((name) => name !== ''),
  );
  const models: ModelDraft[] = existing.map((model) => ({
    ...model,
    thinking: model.thinking !== null ? { ...model.thinking } : null,
  }));
  const added: string[] = [];
  for (const raw of fetched) {
    const name = raw.trim();
    if (name === '' || seen.has(name)) {
      continue;
    }
    seen.add(name);
    added.push(name);
    models.push(modelDraftFromEntry(name));
  }
  return { models, added };
}

/** Removes drafts by trimmed model name (used to undo a provider refresh merge). */
export function removeModelDraftsByName(
  existing: readonly ModelDraft[],
  names: readonly string[],
): ModelDraft[] {
  const remove = new Set(names.map((name) => name.trim()));
  return existing.filter((model) => !remove.has(model.name.trim()));
}

/** Exact token count with locale grouping, used for titles/tooltips. */
export function formatExactTokens(value: number): string {
  return value.toLocaleString('zh-CN');
}
