import { existsSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import type { ToolExecutor } from '../src/index.js';
import {
  createCore,
  createPermissionEngine,
  createTaskRuntime,
} from '../src/index.js';
import { danglingToolErrorContent, findDanglingToolCalls } from '../src/agent/tool-backfill.js';
import type { Message as RuntimeMessage } from '../src/agent/contracts.js';
import { messageText, parseToolArgs } from '../src/util/message-content.js';
import { mergeUsageSummaries, summarizeUsageEntries } from '../src/util/usage-summary.js';
import { cleanupTempDirs, makeTempDir, makeWorkspace, ScriptedChatModel, writeText } from './helpers.js';

describe('shared message content helpers', () => {
  it('extracts text from strings and LangChain-style content blocks', () => {
    expect(messageText('hello')).toBe('hello');
    expect(messageText([{ type: 'text', text: 'a' }, 'b', { text: 'c' }, { image: true }])).toBe('abc');
    expect(messageText({ text: 'not-array' })).toBe('');
    expect(messageText(undefined)).toBe('');
    expect(messageText([{ text: 42 }])).toBe('');
  });

  it('parses tool arguments with a safe empty-object fallback', () => {
    expect(parseToolArgs('{"path":"a.txt"}')).toEqual({ path: 'a.txt' });
    expect(parseToolArgs('null')).toEqual({});
    expect(parseToolArgs('[1,2]')).toEqual({});
    expect(parseToolArgs('{bad json')).toEqual({});
    expect(parseToolArgs('"text"')).toEqual({});
  });
});

describe('shared usage summary helpers', () => {
  it('aggregates per-call usage with unknown cache state preserved', () => {
    const summary = summarizeUsageEntries([
      { model: 'A', inputTokens: 100, outputTokens: 10, cachedTokens: 40, reasoningTokens: 5 },
      { model: 'A', inputTokens: 50, outputTokens: 5 },
      { model: 'B', inputTokens: 20, outputTokens: 2, cachedTokens: 0 },
    ]);
    expect(summary).toEqual({
      calls: 3,
      inputTokens: 170,
      outputTokens: 17,
      cachedTokens: 40,
      cachedInputTokens: 120,
      cacheHitRate: 40 / 120,
      reasoningTokens: 5,
      byModel: {
        A: {
          calls: 2,
          inputTokens: 150,
          outputTokens: 15,
          cachedTokens: 40,
          cachedInputTokens: 100,
          cacheHitRate: 40 / 100,
        },
        B: {
          calls: 1,
          inputTokens: 20,
          outputTokens: 2,
          cachedTokens: 0,
          cachedInputTokens: 20,
          cacheHitRate: 0,
        },
      },
    });
    const noCalls = summarizeUsageEntries([]);
    expect(noCalls).toEqual({ calls: 0, inputTokens: 0, outputTokens: 0 });
    expect('byModel' in noCalls).toBe(false);
    const unknownCache = summarizeUsageEntries([{ model: 'A', inputTokens: 5, outputTokens: 1 }]);
    expect('cachedTokens' in unknownCache).toBe(false);
    expect('cacheHitRate' in unknownCache).toBe(false);
  });

  it('merges aggregated summaries and recomputes cache hit rates', () => {
    const merged = mergeUsageSummaries([
      {
        calls: 2,
        inputTokens: 100,
        outputTokens: 10,
        cachedTokens: 25,
        reasoningTokens: 2,
        byModel: { A: { calls: 2, inputTokens: 100, outputTokens: 10, cachedTokens: 25 } },
      },
      {
        calls: 1,
        inputTokens: 50,
        outputTokens: 5,
        cachedTokens: 5,
        byModel: { A: { calls: 1, inputTokens: 50, outputTokens: 5, cachedTokens: 5 } },
      },
    ]);
    expect(merged).toEqual({
      calls: 3,
      inputTokens: 150,
      outputTokens: 15,
      cachedTokens: 30,
      cachedInputTokens: 150,
      cacheHitRate: 30 / 150,
      reasoningTokens: 2,
      byModel: {
        A: {
          calls: 3,
          inputTokens: 150,
          outputTokens: 15,
          cachedTokens: 30,
          cachedInputTokens: 150,
          cacheHitRate: 30 / 150,
        },
      },
    });
    expect(mergeUsageSummaries([{ calls: 1, inputTokens: 5, outputTokens: 1 }])).toEqual({
      calls: 1,
      inputTokens: 5,
      outputTokens: 1,
    });
  });

  it('keeps cache hit rates weighted only by calls with cached data across merges', () => {
    const mixed = summarizeUsageEntries([
      { model: 'A', inputTokens: 100, outputTokens: 10, cachedTokens: 40 },
      { model: 'A', inputTokens: 50, outputTokens: 5 },
    ]);
    expect(mixed.cacheHitRate).toBe(0.4);
    expect(mixed.cachedInputTokens).toBe(100);
    // Merging a single summary must preserve its hit rate and weighted inputs.
    expect(mergeUsageSummaries([mixed])).toEqual(mixed);
    const doubled = mergeUsageSummaries([mixed, mixed]);
    expect(doubled.cachedTokens).toBe(80);
    expect(doubled.cachedInputTokens).toBe(200);
    expect(doubled.cacheHitRate).toBe(0.4);
    expect(doubled.byModel?.A?.cacheHitRate).toBe(0.4);

    const zeroHit = summarizeUsageEntries([
      { model: 'A', inputTokens: 80, outputTokens: 4, cachedTokens: 0 },
    ]);
    const combined = mergeUsageSummaries([mixed, zeroHit]);
    expect(combined.cachedTokens).toBe(40);
    expect(combined.cachedInputTokens).toBe(180);
    expect(combined.cacheHitRate).toBeCloseTo(40 / 180, 10);
    expect(combined.byModel?.A?.cacheHitRate).toBeCloseTo(40 / 180, 10);

    // Legacy summaries without cachedInputTokens fall back to their reported
    // rate (or input total) instead of dividing by all input tokens.
    const legacyMerged = mergeUsageSummaries([
      {
        calls: 2,
        inputTokens: 150,
        outputTokens: 15,
        cachedTokens: 40,
        cacheHitRate: 0.4,
        byModel: {
          A: { calls: 2, inputTokens: 150, outputTokens: 15, cachedTokens: 40, cacheHitRate: 0.4 },
        },
      },
      summarizeUsageEntries([{ model: 'A', inputTokens: 50, outputTokens: 5, cachedTokens: 10 }]),
    ]);
    expect(legacyMerged.cachedInputTokens).toBe(150);
    expect(legacyMerged.cacheHitRate).toBeCloseTo(50 / 150, 10);
  });
});

describe('shared dangling tool-call backfill helpers', () => {
  it('lists unanswered assistant tool calls once in message order', () => {
    const messages: Array<Pick<RuntimeMessage, 'role' | 'toolCalls' | 'toolCallId' | 'turnId'>> = [
      {
        role: 'assistant',
        toolCalls: [{ id: 'c1', name: 'read_file', args: {} }],
        turnId: 't1',
      },
      { role: 'tool', toolCallId: 'c1', turnId: 't1' },
      {
        role: 'assistant',
        toolCalls: [
          { id: 'c2', name: 'grep', args: {} },
          { id: 'c3', name: 'write_file', args: {} },
        ],
        turnId: 't2',
      },
      { role: 'assistant', toolCalls: [{ id: 'c2', name: 'grep', args: {} }], turnId: 't3' },
      { role: 'user' },
    ];
    expect(findDanglingToolCalls(messages)).toEqual([
      { toolCallId: 'c2', toolName: 'grep', turnId: 't2' },
      { toolCallId: 'c3', toolName: 'write_file', turnId: 't2' },
    ]);
    expect(danglingToolErrorContent('运行已取消', 'grep')).toBe('错误：运行已取消（工具 grep 未完成）');
  });
});

describe('task runtime executor injection', () => {
  it('uses the injected tool executor instead of creating a private one', async () => {
    const ws = makeWorkspace('hygiene-executor');
    const model = new ScriptedChatModel([
      { content: '', toolCalls: [{ id: 'echo_1', name: 'echo', arguments: { text: 'hi' } }] },
      { content: 'done' },
    ]);
    const seen: string[] = [];
    const executor: ToolExecutor = {
      async execute(request) {
        seen.push(request.toolCallId);
        return {
          result: { ok: true, content: 'from-injected-executor' },
          persistedContent: 'from-injected-executor',
          durationMs: 1,
          credential: false,
        };
      },
    };
    const echoTool = {
      name: 'echo',
      description: 'echo text',
      parameters: z.object({ text: z.string() }).strict(),
      kind: 'read' as const,
      async handler(args: { text: string }) {
        return { ok: true, content: `echo:${args.text}` };
      },
    };
    const runtime = createTaskRuntime({
      llm: model,
      tools: [echoTool],
      executor,
      permission: createPermissionEngine({ workspace: ws.workspace }),
      workspace: ws.workspace,
      dataDir: ws.dataDir,
    });
    const result = await runtime.runTask({
      systemPrompt: 'sys',
      history: [],
      task: 'say hi',
      approvals: () => false,
      budget: { maxRounds: 3 },
      signal: new AbortController().signal,
      eventSink: () => undefined,
    });
    expect(result.finishReason).toBe('stop');
    expect(result.text).toBe('done');
    expect(seen).toEqual(['echo_1']);
    expect(
      model.calls[1]?.messages.some(
        (message) => message.role === 'tool' && message.content === 'from-injected-executor',
      ),
    ).toBe(true);
  });

  it('wires core.tools.executor through createCore().createTaskRuntime and honors an override', async () => {
    const appHome = makeTempDir('hygiene-core-executor');
    const repoRoot = makeTempDir('hygiene-core-executor-repo');
    writeText(repoRoot, 'a.txt', 'hello core executor\n');
    const core = await createCore({ appHome, env: {} });
    try {
      const workspace = core.tools.workspaceFactory(repoRoot);
      const permission = core.permission({ workspace });
      let sharedCalls = 0;
      const originalExecute = core.tools.executor.execute.bind(core.tools.executor);
      core.tools.executor.execute = async (request) => {
        sharedCalls += 1;
        return originalExecute(request);
      };
      const run = async (llm: ScriptedChatModel, override?: ToolExecutor): Promise<string> => {
        const runtime = core.createTaskRuntime({
          llm,
          permission,
          workspace,
          ...(override !== undefined ? { executor: override } : {}),
        });
        const result = await runtime.runTask({
          systemPrompt: 'sys',
          history: [],
          task: 'read a.txt',
          approvals: () => false,
          budget: { maxRounds: 4 },
          signal: new AbortController().signal,
          eventSink: () => undefined,
        });
        expect(result.finishReason).toBe('stop');
        return result.text;
      };

      const sharedText = await run(
        new ScriptedChatModel([
          {
            content: '',
            toolCalls: [{ id: 'core_read_1', name: 'read_file', arguments: { path: 'a.txt' } }],
          },
          { content: 'shared done' },
        ]),
      );
      expect(sharedText).toBe('shared done');
      expect(sharedCalls).toBe(1);

      let overrideCalls = 0;
      const override: ToolExecutor = {
        async execute() {
          overrideCalls += 1;
          return {
            result: { ok: true, content: 'override output' },
            persistedContent: 'override output',
            durationMs: 1,
            credential: false,
          };
        },
      };
      const overrideText = await run(
        new ScriptedChatModel([
          {
            content: '',
            toolCalls: [{ id: 'core_read_2', name: 'read_file', arguments: { path: 'a.txt' } }],
          },
          { content: 'override done' },
        ]),
        override,
      );
      expect(overrideText).toBe('override done');
      expect(overrideCalls).toBe(1);
      expect(sharedCalls).toBe(1);
    } finally {
      await core.close();
    }
  });
});

describe('test temp dir cleanup', () => {
  it('removes temp dirs created by makeTempDir', () => {
    const dir = makeTempDir('hygiene-cleanup');
    expect(existsSync(dir)).toBe(true);
    cleanupTempDirs();
    expect(existsSync(dir)).toBe(false);
  });
});
