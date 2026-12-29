import type { MessageRecord } from '../session/types.js';
import { truncateToTokenLimit, estimateTokens } from './tokens.js';

/** LLM-backed archive summary generator port (optional; failure falls back). */
export interface ContextSummarizer {
  summarize(input: {
    sessionId: string;
    messages: readonly MessageRecord[];
    previousSummary?: string;
    maxTokens: number;
  }): Promise<string>;
}

export interface SummaryGenerationResult {
  text: string;
  tokens: number;
  truncated: boolean;
  usedFallback: boolean;
}

const SECTION_LIMIT = 12;
const SNIPPET_LIMIT = 200;

function snippet(text: string, limit = SNIPPET_LIMIT): string {
  const collapsed = text.replace(/\s+/g, ' ').trim();
  if (collapsed.length <= limit) {
    return collapsed;
  }
  return `${collapsed.slice(0, limit)}…`;
}

/**
 * Deterministic fallback summary used when the LLM summarizer is unavailable
 * or fails (Design §8.2 step 1). Covers goals, conclusions, tool usage and
 * carries forward any previous summary verbatim.
 */
export function deterministicFoldSummary(messages: readonly MessageRecord[]): string {
  const previousSummaries: string[] = [];
  const goals: string[] = [];
  const conclusions: string[] = [];
  const toolNotes: string[] = [];

  for (const message of messages) {
    if (message.kind === 'internal_summary') {
      previousSummaries.push(message.content.trim());
      continue;
    }
    if (message.kind === 'internal_status' || message.kind === 'internal_environment') {
      continue;
    }
    if (message.kind === 'internal_memory') {
      continue;
    }
    if (message.role === 'user') {
      if (message.content.trim() !== '') {
        goals.push(snippet(message.content));
      }
    } else if (message.role === 'assistant') {
      if (message.content.trim() !== '') {
        conclusions.push(snippet(message.content));
      }
      if (message.toolCalls !== undefined && message.toolCalls.length > 0) {
        for (const call of message.toolCalls) {
          toolNotes.push(`${call.name}(${snippet(JSON.stringify(call.args ?? {}), 120)})`);
        }
      }
    } else if (message.role === 'tool') {
      toolNotes.push(`tool result: ${snippet(message.content, 160)}`);
    }
  }

  const lines: string[] = ['[上下文摘要（确定性折叠）]'];
  if (previousSummaries.length > 0) {
    lines.push('既有摘要：');
    for (const summary of previousSummaries) {
      lines.push(summary);
    }
  }
  if (goals.length > 0) {
    lines.push('目标与用户请求：');
    for (const goal of goals.slice(-SECTION_LIMIT)) {
      lines.push(`- ${goal}`);
    }
  }
  if (conclusions.length > 0) {
    lines.push('已完成与结论：');
    for (const item of conclusions.slice(-SECTION_LIMIT)) {
      lines.push(`- ${item}`);
    }
  }
  if (toolNotes.length > 0) {
    lines.push('工具与文件：');
    for (const note of toolNotes.slice(-SECTION_LIMIT)) {
      lines.push(`- ${note}`);
    }
  }
  if (lines.length === 1) {
    lines.push('- （无可归档内容）');
  }
  return lines.join('\n');
}

/**
 * Generates the archive summary with the injected LLM summarizer when
 * available, falling back to deterministic folding on failure/blank output.
 * Output is always truncated to `maxTokens` with a truncation marker.
 */
export async function generateSummary(input: {
  sessionId: string;
  messages: readonly MessageRecord[];
  previousSummary?: string;
  maxTokens: number;
  summarizer?: ContextSummarizer;
}): Promise<SummaryGenerationResult> {
  let text: string | undefined;
  let usedFallback = false;
  if (input.summarizer !== undefined) {
    try {
      const generated = await input.summarizer.summarize({
        sessionId: input.sessionId,
        messages: input.messages,
        ...(input.previousSummary !== undefined ? { previousSummary: input.previousSummary } : {}),
        maxTokens: input.maxTokens,
      });
      if (typeof generated === 'string' && generated.trim() !== '') {
        text = generated;
      }
    } catch {
      text = undefined;
    }
  }
  if (text === undefined) {
    usedFallback = true;
    text = deterministicFoldSummary(input.messages);
  }
  const truncated = truncateToTokenLimit(text, input.maxTokens);
  return {
    text: truncated.text,
    tokens: estimateTokens(truncated.text),
    truncated: truncated.truncated,
    usedFallback,
  };
}
