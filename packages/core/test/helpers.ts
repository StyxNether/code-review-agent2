import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { CallUsage } from '@cra2/protocol';
import type {
  ChatMessage,
  ChatModelInvokeOptions,
  ChatModelPort,
  ChatModelResponse,
  ChatStreamEvent,
  ChatToolCall,
} from '../src/llm/model.js';
import { createWorkspace, type Workspace } from '../src/workspace/workspace.js';
import { removeTempPath, TEST_TMP_ROOT } from './tmp-root.js';

export { TEST_TMP_ROOT };

/** Stringifies an arbitrary value without narrowing it to an object type. */
function stringifyUnknown(value: unknown): string {
  return String(value);
}

const createdTempDirs = new Set<string>();

export function makeTempDir(prefix = 'case'): string {
  for (let attempt = 0; ; attempt += 1) {
    try {
      mkdirSync(TEST_TMP_ROOT, { recursive: true });
      const dir = mkdtempSync(path.join(TEST_TMP_ROOT, `${prefix}-`));
      createdTempDirs.add(dir);
      return dir;
    } catch (error) {
      // Another test file may have removed the empty shared root between our
      // mkdirSync and mkdtempSync; recreate it and retry once.
      if (
        attempt === 0 &&
        error instanceof Error &&
        (error as NodeJS.ErrnoException).code === 'ENOENT'
      ) {
        continue;
      }
      throw error;
    }
  }
}

/**
 * Removes temp dirs created by this test file with Windows-friendly retries.
 * Failures are logged and left for the global teardown/next-run sweep instead
 * of failing the test file (e.g. a killed child still releasing its cwd).
 */
export function cleanupTempDirs(): void {
  for (const dir of [...createdTempDirs]) {
    if (removeTempPath(dir)) {
      createdTempDirs.delete(dir);
    }
  }
}

afterAll(() => {
  cleanupTempDirs();
});

export interface TestWorkspace {
  root: string;
  dataDir: string;
  workspace: Workspace;
}

export function makeWorkspace(prefix = 'ws'): TestWorkspace {
  const base = makeTempDir(prefix);
  const root = path.join(base, 'workspace');
  const dataDir = path.join(base, 'data');
  mkdirSync(root, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const workspace = createWorkspace({ root, dataDir, appHome: dataDir });
  return { root, dataDir, workspace };
}

export function writeText(root: string, relativePath: string, content: string | Buffer): string {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}

export interface ScriptedResponse {
  content?: string;
  reasoning?: string;
  toolCalls?: Array<{ id?: string; name: string; arguments: string | Record<string, unknown> }>;
  usage?: CallUsage | null;
  finishReason?: string;
  /** Optional delay before resolving (used by cancellation tests). */
  delayMs?: number;
  /** When set, the call throws this error (or creates an Error from the message). */
  error?: unknown;
  /** Optional explicit streaming chunks; defaults to chunking `content`. */
  streamChunks?: string[];
}

export interface ScriptedCall {
  messages: ChatMessage[];
  options: ChatModelInvokeOptions | undefined;
}

function toUsage(response: ScriptedResponse): CallUsage | undefined {
  if (response.usage === null) {
    return undefined;
  }
  if (response.usage !== undefined) {
    return response.usage;
  }
  return undefined;
}

function normalizeToolCalls(response: ScriptedResponse): ChatToolCall[] | undefined {
  if (response.toolCalls === undefined || response.toolCalls.length === 0) {
    return undefined;
  }
  return response.toolCalls.map((call) => ({
    ...(call.id !== undefined ? { id: call.id } : {}),
    name: call.name,
    arguments:
      typeof call.arguments === 'string' ? call.arguments : JSON.stringify(call.arguments),
  }));
}

function toResponse(response: ScriptedResponse): ChatModelResponse {
  const usage = toUsage(response);
  const toolCalls = normalizeToolCalls(response);
  return {
    content: response.content ?? '',
    ...(response.reasoning !== undefined ? { reasoning: response.reasoning } : {}),
    ...(response.finishReason !== undefined ? { finishReason: response.finishReason } : {}),
    ...(toolCalls !== undefined ? { toolCalls } : {}),
    ...(usage !== undefined ? { usage } : {}),
  };
}

async function delay(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) {
    if (signal?.aborted) {
      const error = new Error('aborted');
      error.name = 'AbortError';
      throw error;
    }
    return;
  }
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = (): void => {
      clearTimeout(timer);
      const error = new Error('aborted');
      error.name = 'AbortError';
      reject(error);
    };
    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function chunkContent(content: string): string[] {
  if (content === '') {
    return [];
  }
  const chunks: string[] = [];
  const size = Math.max(1, Math.ceil(content.length / 3));
  for (let index = 0; index < content.length; index += size) {
    chunks.push(content.slice(index, index + size));
  }
  return chunks;
}

/**
 * Deterministic scripted ChatModelPort for tests: scripted responses, stream
 * chunks, tool calls and usage. Exhaustion throws to prevent false positives.
 */
export class ScriptedChatModel implements ChatModelPort {
  readonly modelRef: string;
  readonly model: string;
  readonly calls: ScriptedCall[] = [];
  private readonly responses: ScriptedResponse[];
  private index = 0;

  constructor(responses: readonly ScriptedResponse[], options: { modelRef?: string; model?: string } = {}) {
    this.responses = responses.map((response) => ({ ...response }));
    this.modelRef = options.modelRef ?? 'Test/scripted';
    this.model = options.model ?? 'scripted';
  }

  get remaining(): number {
    return this.responses.length - this.index;
  }

  private next(messages: readonly ChatMessage[], options?: ChatModelInvokeOptions): ScriptedResponse {
    const response = this.responses[this.index];
    if (response === undefined) {
      throw new Error(`ScriptedChatModel responses exhausted at call ${String(this.index + 1)}`);
    }
    this.index += 1;
    this.calls.push({ messages: messages.map((message) => ({ ...message })), options });
    if (response.error !== undefined) {
      if (response.error instanceof Error) {
        throw response.error;
      }
      throw new Error(stringifyUnknown(response.error));
    }
    return response;
  }

  async invoke(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): Promise<ChatModelResponse> {
    const response = this.next(messages, options);
    await delay(response.delayMs ?? 0, options?.signal);
    return toResponse(response);
  }

  async *stream(
    messages: readonly ChatMessage[],
    options?: ChatModelInvokeOptions,
  ): AsyncIterable<ChatStreamEvent> {
    const response = this.next(messages, options);
    await delay(response.delayMs ?? 0, options?.signal);
    if (response.reasoning !== undefined && response.reasoning !== '') {
      yield { type: 'reasoning', delta: response.reasoning };
    }
    const chunks = response.streamChunks ?? chunkContent(response.content ?? '');
    for (const chunk of chunks) {
      if (options?.signal?.aborted) {
        const error = new Error('aborted');
        error.name = 'AbortError';
        throw error;
      }
      if (chunk !== '') {
        yield { type: 'text', delta: chunk };
      }
    }
    yield { type: 'done', response: toResponse(response) };
  }
}
