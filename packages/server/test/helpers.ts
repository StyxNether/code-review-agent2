import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import type {
  ChatMessage,
  ChatModelInvokeOptions,
  ChatModelPort,
  ChatModelResponse,
  ChatStreamEvent,
  ChatToolDefinition,
} from '@cra2/core';
import type { CallUsage } from '@cra2/protocol';
import { createServer } from '../src/index.js';
import type { ServerOptions } from '../src/index.js';
import type { ServerApp } from '../src/types.js';

export interface ToolCallSpec {
  id?: string;
  name: string;
  args: unknown;
}

export type ScriptStep =
  | { kind: 'text'; text: string; chunkSize?: number; usage?: CallUsage; finishReason?: string }
  | { kind: 'tool'; toolCalls: ToolCallSpec[]; text?: string; usage?: CallUsage }
  | { kind: 'error'; error: Error }
  | { kind: 'wait'; promise: Promise<void>; text?: string };

const DEFAULT_USAGE: CallUsage = { inputTokens: 100, outputTokens: 20, cachedTokens: 40 };

function abortError(): Error {
  const error = new Error('aborted');
  error.name = 'AbortError';
  return error;
}

async function waitWithAbort(signal: AbortSignal | undefined, promise: Promise<void>): Promise<void> {
  if (signal === undefined) {
    await promise;
    return;
  }
  if (signal.aborted) {
    throw abortError();
  }
  let onAbort: (() => void) | undefined;
  const abortPromise = new Promise<never>((_, reject) => {
    onAbort = () => reject(abortError());
    signal.addEventListener('abort', onAbort, { once: true });
  });
  try {
    await Promise.race([promise, abortPromise]);
  } finally {
    if (onAbort !== undefined) {
      signal.removeEventListener('abort', onAbort);
    }
  }
}

/** Scripted ChatModelPort for server contract tests (no network). */
export class ScriptedServerModel implements ChatModelPort {
  readonly modelRef = 'Test/mock-model';
  readonly model = 'mock-model';
  readonly calls: ChatMessage[][] = [];
  readonly toolSets: Array<readonly ChatToolDefinition[] | undefined> = [];
  private index = 0;

  constructor(private readonly steps: ScriptStep[]) {}

  private nextStep(): ScriptStep {
    const step = this.steps[this.index];
    this.index += 1;
    if (step === undefined) {
      throw new Error('script exhausted');
    }
    return step;
  }

  private toResponse(step: Exclude<ScriptStep, { kind: 'error' } | { kind: 'wait' }>): ChatModelResponse {
    if (step.kind === 'tool') {
      const base = this.index;
      return {
        content: step.text ?? '',
        toolCalls: step.toolCalls.map((call, callIndex) => ({
          id: call.id ?? `call_${String(base)}_${String(callIndex)}`,
          name: call.name,
          arguments: JSON.stringify(call.args),
        })),
        usage: step.usage ?? DEFAULT_USAGE,
        finishReason: 'tool_calls',
      };
    }
    return {
      content: step.text,
      usage: step.usage ?? DEFAULT_USAGE,
      finishReason: step.finishReason ?? 'stop',
    };
  }

  async invoke(messages: readonly ChatMessage[], options: ChatModelInvokeOptions = {}): Promise<ChatModelResponse> {
    this.calls.push([...messages]);
    this.toolSets.push(options.tools);
    const step = this.nextStep();
    if (step.kind === 'error') {
      throw step.error;
    }
    if (step.kind === 'wait') {
      if (step.text !== undefined) {
        await waitWithAbort(options.signal, step.promise);
      } else {
        await waitWithAbort(options.signal, step.promise);
      }
      return { content: '', usage: DEFAULT_USAGE, finishReason: 'stop' };
    }
    return this.toResponse(step);
  }

  async *stream(
    messages: readonly ChatMessage[],
    options: ChatModelInvokeOptions = {},
  ): AsyncIterable<ChatStreamEvent> {
    this.calls.push([...messages]);
    this.toolSets.push(options.tools);
    const step = this.nextStep();
    if (step.kind === 'error') {
      throw step.error;
    }
    if (step.kind === 'wait') {
      if (step.text !== undefined && step.text !== '') {
        yield { type: 'text', delta: step.text };
      }
      await waitWithAbort(options.signal, step.promise);
      yield { type: 'done', response: { content: step.text ?? '', usage: DEFAULT_USAGE, finishReason: 'stop' } };
      return;
    }
    const response = this.toResponse(step);
    if (response.content !== '') {
      const chunkSize = step.kind === 'text' ? (step.chunkSize ?? Math.max(1, Math.ceil(step.text.length / 3))) : 4;
      const text = response.content;
      for (let offset = 0; offset < text.length; offset += chunkSize) {
        yield { type: 'text', delta: text.slice(offset, offset + chunkSize) };
      }
    }
    yield { type: 'done', response };
  }
}

export interface TestContext {
  root: string;
  appHome: string;
  workspaceDir: string;
  server: ServerApp;
  model: ScriptedServerModel;
  cleanup(): Promise<void>;
}

export interface TestServerOptions {
  steps?: ScriptStep[];
  model?: ScriptedServerModel;
  envWriter?: ServerOptions['envWriter'];
  webDistDir?: string;
  heartbeatMs?: number;
  extraOptions?: Partial<ServerOptions>;
}

const createdTempRoots = new Set<string>();

export function createTempRoot(prefix = 'cra2-m5-'): { root: string; appHome: string; workspaceDir: string } {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  createdTempRoots.add(root);
  const appHome = path.join(root, 'home');
  const workspaceDir = path.join(root, 'workspace');
  mkdirSync(appHome, { recursive: true });
  mkdirSync(workspaceDir, { recursive: true });
  return { root, appHome, workspaceDir };
}

function removeTempRoot(root: string): void {
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    createdTempRoots.delete(root);
  } catch (error) {
    process.stderr.write(
      `[test-cleanup] 未能清理临时目录 ${root}：${error instanceof Error ? error.message : String(error)}\n`,
    );
  }
}

/** Removes temp roots created by this test file that were not cleaned up explicitly. */
export function cleanupTempRoots(): void {
  for (const root of [...createdTempRoots]) {
    removeTempRoot(root);
  }
}

afterAll(() => {
  cleanupTempRoots();
});

export async function createTestServer(options: TestServerOptions = {}): Promise<TestContext> {
  const { root, appHome, workspaceDir } = createTempRoot();
  const model = options.model ?? new ScriptedServerModel(options.steps ?? []);
  const server = await createServer({
    appHome,
    env: { HOME: root },
    llm: model,
    token: 'test-token',
    heartbeatMs: options.heartbeatMs ?? 60_000,
    probe: async (resolved) => ({
      status: 'ok',
      detail: '',
      model: resolved.model,
      modelRef: resolved.modelRef,
    }),
    ...(options.envWriter !== undefined ? { envWriter: options.envWriter } : {}),
    ...(options.webDistDir !== undefined ? { webDistDir: options.webDistDir } : {}),
    ...options.extraOptions,
  });
  return {
    root,
    appHome,
    workspaceDir,
    server,
    model,
    async cleanup() {
      await server.close();
      removeTempRoot(root);
    },
  };
}

export const BASE_URL = 'http://127.0.0.1';

export async function api(
  server: ServerApp,
  pathname: string,
  init: RequestInit & { token?: string; json?: unknown } = {},
): Promise<Response> {
  const headers = new Headers(init.headers);
  const token = init.token ?? server.token;
  if (token !== '') {
    headers.set('authorization', `Bearer ${token}`);
  }
  let body = init.body;
  if (init.json !== undefined) {
    headers.set('content-type', 'application/json');
    body = JSON.stringify(init.json);
  }
  return server.fetch(
    new Request(`${BASE_URL}${pathname}`, {
      ...init,
      ...(body !== undefined ? { body } : {}),
      headers,
    }),
  );
}

export async function jsonOf<T = unknown>(response: Response): Promise<T> {
  return (await response.json()) as T;
}

export async function writeValidModels(server: ServerApp, apiKey: string | null = 'sk-test-secret-key-1234'): Promise<void> {
  const provider = {
    name: 'Test',
    base_url: 'http://127.0.0.1:1',
    models: ['mock-model'],
    ...(apiKey !== null ? { api_key: apiKey } : {}),
  };
  const response = await api(server, '/api/config', {
    method: 'PUT',
    json: { models: { default: 'Test/mock-model', providers: [provider] } },
  });
  if (!response.ok) {
    throw new Error(`write config failed: ${String(response.status)} ${await response.text()}`);
  }
}

export interface SseFrame {
  id?: string;
  event?: string;
  data?: unknown;
  raw: string;
}

/** Incrementally parses an SSE response stream for assertions. */
export class SseReader {
  private buffer = '';
  private readonly frames: SseFrame[] = [];
  private readonly waiters: Array<{
    predicate: (frame: SseFrame) => boolean;
    resolve: (frame: SseFrame) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }> = [];
  private closed = false;

  private constructor(private readonly reader: ReadableStreamDefaultReader<Uint8Array>) {
    void this.pump();
  }

  static async open(response: Response): Promise<SseReader> {
    if (response.body === null) {
      throw new Error('SSE response has no body');
    }
    return new SseReader(response.body.getReader());
  }

  private async pump(): Promise<void> {
    const decoder = new TextDecoder();
    try {
      for (;;) {
        const { done, value } = await this.reader.read();
        if (done) {
          break;
        }
        this.buffer += decoder.decode(value, { stream: true });
        this.drain();
      }
    } catch {
      // Stream cancelled by reader.close(); ignore.
    }
  }

  private drain(): void {
    for (;;) {
      const index = this.buffer.indexOf('\n\n');
      if (index < 0) {
        return;
      }
      const raw = this.buffer.slice(0, index);
      this.buffer = this.buffer.slice(index + 2);
      const frame = parseFrame(raw);
      this.frames.push(frame);
      for (let i = this.waiters.length - 1; i >= 0; i -= 1) {
        const waiter = this.waiters[i];
        if (waiter === undefined) {
          continue;
        }
        if (waiter.predicate(frame)) {
          clearTimeout(waiter.timer);
          this.waiters.splice(i, 1);
          waiter.resolve(frame);
        }
      }
    }
  }

  get all(): SseFrame[] {
    return [...this.frames];
  }

  waitFor(predicate: (frame: SseFrame) => boolean, timeoutMs = 8_000): Promise<SseFrame> {
    const existing = this.frames.find(predicate);
    if (existing !== undefined) {
      return Promise.resolve(existing);
    }
    return new Promise<SseFrame>((resolve, reject) => {
      const timer = setTimeout(() => {
        const index = this.waiters.findIndex((entry) => entry.timer === timer);
        if (index >= 0) {
          this.waiters.splice(index, 1);
        }
        reject(new Error('timed out waiting for SSE frame'));
      }, timeoutMs);
      this.waiters.push({ predicate, resolve, reject, timer });
    });
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    try {
      await this.reader.cancel();
    } catch {
      // Already closed.
    }
  }
}

function parseFrame(raw: string): SseFrame {
  const frame: SseFrame = { raw };
  for (const line of raw.split('\n')) {
    if (line.startsWith('id: ')) {
      frame.id = line.slice(4).trim();
    } else if (line.startsWith('event: ')) {
      frame.event = line.slice(7).trim();
    } else if (line.startsWith('data: ')) {
      try {
        frame.data = JSON.parse(line.slice(6)) as unknown;
      } catch {
        frame.data = line.slice(6);
      }
    }
  }
  return frame;
}

export function durableFrameOfType(reader: SseReader, type: string, minSeq = 0): Promise<SseFrame> {
  return reader.waitFor(
    (frame) => frame.event === type && frame.id !== undefined && Number(frame.id) > minSeq,
  );
}

export function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
