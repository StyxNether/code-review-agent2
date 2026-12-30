import type { UsageSummary } from '@cra2/protocol';

/** One call's usage plus the model that produced it, used for in-memory summaries. */
export interface UsageEntry {
  model: string;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

interface ModelAccumulator {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens: number;
  cachedInput: number;
  hasCached: boolean;
}

function emptyModelAccumulator(): ModelAccumulator {
  return { calls: 0, inputTokens: 0, outputTokens: 0, cachedTokens: 0, cachedInput: 0, hasCached: false };
}

/**
 * Aggregates per-call usage into a UsageSummary. Cache hit rates only count
 * calls whose provider actually reported cached tokens; unknown stays unknown.
 */
export function summarizeUsageEntries(entries: readonly UsageEntry[]): UsageSummary {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  let cachedInput = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  const byModel = new Map<string, ModelAccumulator>();
  for (const entry of entries) {
    inputTokens += entry.inputTokens;
    outputTokens += entry.outputTokens;
    const accumulator = byModel.get(entry.model) ?? emptyModelAccumulator();
    accumulator.calls += 1;
    accumulator.inputTokens += entry.inputTokens;
    accumulator.outputTokens += entry.outputTokens;
    if (entry.cachedTokens !== undefined) {
      cachedTokens += entry.cachedTokens;
      cachedInput += entry.inputTokens;
      hasCached = true;
      accumulator.cachedTokens += entry.cachedTokens;
      accumulator.cachedInput += entry.inputTokens;
      accumulator.hasCached = true;
    }
    if (entry.reasoningTokens !== undefined) {
      reasoningTokens += entry.reasoningTokens;
      hasReasoning = true;
    }
    byModel.set(entry.model, accumulator);
  }
  const byModelSummary: Record<
    string,
    {
      calls: number;
      inputTokens: number;
      outputTokens: number;
      cachedTokens?: number;
      cacheHitRate?: number;
    }
  > = {};
  for (const [model, accumulator] of byModel) {
    byModelSummary[model] = {
      calls: accumulator.calls,
      inputTokens: accumulator.inputTokens,
      outputTokens: accumulator.outputTokens,
      ...(accumulator.hasCached ? { cachedTokens: accumulator.cachedTokens } : {}),
      ...(accumulator.hasCached && accumulator.cachedInput > 0
        ? { cacheHitRate: Math.min(1, accumulator.cachedTokens / accumulator.cachedInput) }
        : {}),
    };
  }
  return {
    calls: entries.length,
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasCached && cachedInput > 0 ? { cacheHitRate: Math.min(1, cachedTokens / cachedInput) } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(entries.length > 0 ? { byModel: byModelSummary } : {}),
  };
}

/** Merges already-aggregated usage summaries (e.g. per-file review runs). */
export function mergeUsageSummaries(summaries: readonly UsageSummary[]): UsageSummary {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedTokens = 0;
  let hasCached = false;
  let cachedInput = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  const byModel: Record<
    string,
    { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number; cacheHitRate?: number }
  > = {};
  for (const summary of summaries) {
    calls += summary.calls;
    inputTokens += summary.inputTokens;
    outputTokens += summary.outputTokens;
    if (summary.cachedTokens !== undefined) {
      hasCached = true;
      cachedTokens += summary.cachedTokens;
      cachedInput += summary.inputTokens;
    }
    if (summary.reasoningTokens !== undefined) {
      hasReasoning = true;
      reasoningTokens += summary.reasoningTokens;
    }
    for (const [model, item] of Object.entries(summary.byModel ?? {})) {
      const existing = byModel[model] ?? { calls: 0, inputTokens: 0, outputTokens: 0 };
      existing.calls += item.calls;
      existing.inputTokens += item.inputTokens;
      existing.outputTokens += item.outputTokens;
      if (item.cachedTokens !== undefined) {
        existing.cachedTokens = (existing.cachedTokens ?? 0) + item.cachedTokens;
      }
      byModel[model] = existing;
    }
  }
  for (const item of Object.values(byModel)) {
    if (item.cachedTokens !== undefined && item.inputTokens > 0) {
      item.cacheHitRate = Math.min(1, item.cachedTokens / item.inputTokens);
    }
  }
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(hasCached ? { cachedTokens } : {}),
    ...(hasCached && cachedInput > 0 ? { cacheHitRate: Math.min(1, cachedTokens / cachedInput) } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
    ...(Object.keys(byModel).length > 0 ? { byModel } : {}),
  };
}
