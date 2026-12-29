import type {
  ChatMessage,
  ChatModelInvokeOptions,
  ChatModelPort,
  ChatModelResponse,
  ChatStreamEvent,
  ChatToolCall,
} from '@cra2/core';
import type { CallUsage } from '@cra2/protocol';
import type { EvalScriptStep } from './types.js';

export interface ScriptedModelCall {
  messages: ChatMessage[];
  options: ChatModelInvokeOptions | undefined;
}

function toUsage(step: EvalScriptStep): CallUsage | undefined {
  if (step.usage === undefined || step.usage === null) {
    return undefined;
  }
  return {
    inputTokens: step.usage.inputTokens,
    outputTokens: step.usage.outputTokens,
    ...(step.usage.cachedTokens !== undefined ? { cachedTokens: step.usage.cachedTokens } : {}),
    ...(step.usage.reasoningTokens !== undefined
      ? { reasoningTokens: step.usage.reasoningTokens }
      : {}),
  };
}

function toToolCalls(step: EvalScriptStep): ChatToolCall[] | undefined {
  if (step.toolCalls === undefined || step.toolCalls.length === 0) {
    return undefined;
  }
  return step.toolCalls.map((call) => ({
    ...(call.id !== undefined ? { id: call.id } : {}),
    name: call.name,
    arguments:
      typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
  }));
}

function toResponse(step: EvalScriptStep): ChatModelResponse {
  const usage = toUsage(step);
  const toolCalls = toToolCalls(step);
  return {
    content: step.content ?? '',
    ...(step.reasoning !== undefined ? { reasoning: step.reasoning } : {}),
    finishReason: step.finishReason ?? (toolCalls !== undefined ? 'tool_calls' : 'stop'),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

function chunkText(content: string): string[] {
  if (content === '') {
    return [];
  }
  const size = Math.max(1, Math.ceil(content.length / 3));
  const chunks: string[] = [];
  for (let index = 0; index < content.length; index += size) {
    chunks.push(content.slice(index, index + size));
  }
  return chunks;
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted === true) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => resolve(), ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal?.aborted === true) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * Deterministic eval ChatModelPort: replays fixture steps in order, records
 * every call (messages/options) and throws when the script is exhausted so a
 * broken runtime cannot silently pass (`ScriptedChatModel` semantics).
 */
export class EvalScriptedModel implements ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  readonly calls: ScriptedModelCall[] = [];
  private readonly steps: EvalScriptStep[];
  private index = 0;

  constructor(
    steps: readonly EvalScriptStep[],
    options: { modelRef?: string; model?: string } = {},
  ) {
    this.steps = steps.map((step) => ({ ...step }));
    this.modelRef = options.modelRef ?? 'Eval/scripted';
    this.model = options.model ?? 'scripted';
  }

  private next(messages: readonly ChatMessage[], options?: ChatModelInvokeOptions): EvalScriptStep {
    const step = this.steps[this.index];
    if (step === undefined) {
      throw new Error(`Eval 脚本响应已耗尽（第 ${String(this.index + 1)} 次调用）`);
    }
    this.index += 1;
    this.calls.push({
      messages: messages.map((message) => ({ ...message })),
      options,
    });
    if (step.error !== undefined) {
      throw new Error(step.error);
    }
    return step;
  }

  async invoke(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): Promise<ChatModelResponse> {
    const step = this.next(messages, options);
    await delay(step.delayMs ?? 0, options?.signal);
    return toResponse(step);
  }

  async *stream(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): AsyncIterable<ChatStreamEvent> {
    const step = this.next(messages, options);
    await delay(step.delayMs ?? 0, options?.signal);
    if (step.reasoning !== undefined && step.reasoning !== '') {
      yield { type: 'reasoning', delta: step.reasoning };
    }
    for (const chunk of chunkText(step.content ?? '')) {
      if (options?.signal?.aborted === true) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (chunk !== '') {
        yield { type: 'text', delta: chunk };
      }
    }
    yield { type: 'done', response: toResponse(step) };
  }
}
