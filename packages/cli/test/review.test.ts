import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createStorage } from '@cra2/core';
import { acquireServerLock } from '@cra2/server';
import { runCli } from '../src/index.js';
import { EvalScriptedModel } from '../src/eval/scripted-model.js';
import { createCliTestContext, FakeCliIo, writeTestModels, writeWorkspaceFile } from './helpers.js';

function reviewJson(file: string, severity: '严重' | '一般' | '建议' | null): string {
  const findings =
    severity === null
      ? []
      : [
          {
            severity,
            location: `${file}:1`,
            issue: severity === '严重' ? '语法错误' : '风格问题',
            suggestion: '修改代码',
            uncertain: false,
          },
        ];
  return JSON.stringify({
    files: [{ file, findings, summary: findings.length > 0 ? '发现问题' : '未发现问题' }],
    summary: findings.length > 0 ? '发现 1 个问题' : '未发现问题',
  });
}

describe('cra2 review command', () => {
  it('prints guidance and exits 2 when no model configuration exists', async () => {
    const ctx = createCliTestContext();
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'def broken(:\n');
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(['review', 'buggy.py', '--json'], io);
    expect(code).toBe(2);
    expect(io.stdoutText).toBe('');
    expect(io.stderrText).toContain('尚未配置可用的模型');
    expect(io.stderrText).toContain('cra2 serve');
  });

  it('reviews a file with a scripted model, returns canonical JSON and exit 1 for severe findings', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'def broken(:\n    pass\n');
    const model = new EvalScriptedModel([
      {
        content: reviewJson('buggy.py', '严重'),
        usage: { inputTokens: 500, outputTokens: 80, cachedTokens: 200 },
      },
    ]);
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(['review', 'buggy.py', '--json'], io, {
      createModel: () => model,
    });
    expect(code).toBe(1);
    expect(io.stderrText).toBe('');
    const parsed = JSON.parse(io.stdoutText) as {
      files: Array<{ file: string; findings: Array<{ severity: string }> }>;
      summary: string;
    };
    expect(parsed.files[0]?.file).toBe('buggy.py');
    expect(parsed.files[0]?.findings[0]?.severity).toBe('严重');
    expect(parsed.summary).toBe('发现 1 个问题');
    expect(model.calls).toHaveLength(1);
    expect(model.calls[0]?.messages.some((message) => message.content.includes('def broken(:'))) .toBe(true);
  });

  it('writes Markdown report to -o file and keeps stdout empty', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'print(1)\n');
    const model = new EvalScriptedModel([
      {
        content: reviewJson('buggy.py', '一般'),
        usage: { inputTokens: 500, outputTokens: 80, cachedTokens: 200 },
      },
    ]);
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const out = 'reports/report.md';
    const code = await runCli(['review', 'buggy.py', '-o', out], io, {
      createModel: () => model,
    });
    expect(code).toBe(0);
    expect(io.stdoutText).toBe('');
    expect(io.stderrText).toBe('');
    const report = readFileSync(path.join(ctx.workspace, out), 'utf8');
    expect(report).toContain('# 代码审查报告');
    expect(report).toContain('buggy.py');
    expect(report).toContain('风格问题');
  });

  it('supports stdin review with <stdin> path', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    const model = new EvalScriptedModel([
      {
        content: reviewJson('<stdin>', null),
        usage: { inputTokens: 300, outputTokens: 40, cachedTokens: 100 },
      },
    ]);
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    io.stdinText = 'print("hello")\n';
    const code = await runCli(['review', '-', '--json'], io, {
      createModel: () => model,
    });
    expect(code).toBe(0);
    const parsed = JSON.parse(io.stdoutText) as { files: Array<{ file: string }> };
    expect(parsed.files[0]?.file).toBe('<stdin>');
    expect(
      model.calls[0]?.messages.some((message) => message.content.includes('print("hello")')),
    ).toBe(true);
  });

  it('denies approval-requiring commands in headless review even with --allow-exec', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'print(1)\n');
    const model = new EvalScriptedModel([
      {
        content: '',
        toolCalls: [
          {
            id: 'call_cmd',
            name: 'run_command',
            arguments: { command: 'git status', purpose: '检查状态' },
          },
        ],
        usage: { inputTokens: 400, outputTokens: 30, cachedTokens: 100 },
      },
      {
        content: reviewJson('buggy.py', null),
        usage: { inputTokens: 500, outputTokens: 40, cachedTokens: 200 },
      },
    ]);
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(
      ['review', 'buggy.py', '--json', '--allow-exec', '--permission', 'ask'],
      io,
      { createModel: () => model },
    );
    expect(code).toBe(0);
    expect(model.calls).toHaveLength(2);
    const toolMessage = model.calls[1]?.messages.find((message) => message.role === 'tool');
    expect(toolMessage?.content).toContain('非交互/headless 环境');
    const toolCall = model.calls[1]?.messages
      .filter((message) => message.role === 'assistant')
      .flatMap((message) => message.toolCalls ?? [])
      .find((call) => call.name === 'run_command');
    expect(toolCall?.arguments).toContain('git status');
  });

  it('rejects conflicting flags, bad permission values and missing paths', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    const conflict = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['review', 'a.py', '--no-exec', '--allow-exec'], conflict)).toBe(2);
    expect(conflict.stderrText).toContain('不能同时使用');

    const badMode = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['review', 'a.py', '--permission', 'never'], badMode)).toBe(2);
    expect(badMode.stderrText).toContain('--permission');

    const noPath = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['review'], noPath)).toBe(2);
    expect(noPath.stderrText).toContain('缺少审查路径');

    const badRounds = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['review', 'a.py', '--max-rounds', '0'], badRounds)).toBe(2);
    expect(badRounds.stderrText).toContain('--max-rounds');

    const abortedIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const abortedModel = new EvalScriptedModel([
      { content: reviewJson('buggy.py', null), usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'print(1)\n');
    const abortedCode = await runCli(['review', 'buggy.py', '--json'], abortedIo, {
      createModel: () => abortedModel,
      signal: AbortSignal.abort(),
    });
    expect(abortedCode).toBe(2);
    expect(abortedIo.stderrText).toContain('取消');

    const model = new EvalScriptedModel([]);
    const missing = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(['review', 'missing.py', '--json'], missing, {
      createModel: () => model,
    });
    expect(code).toBe(2);
    expect(missing.stderrText).toContain('路径不存在');
    expect(existsSync(path.join(ctx.workspace, 'missing.py'))).toBe(false);
  });

  it('does not run startup recovery while a server lock is held', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    writeWorkspaceFile(ctx.workspace, 'buggy.py', 'print(1)\n');
    const storage = createStorage({ dataDir: ctx.home, recoverOnOpen: false });
    let sessionId = '';
    let runId = '';
    let turnId = '';
    const approvalId = 'appr-review-live';
    try {
      const session = await storage.sessions.createSession({
        title: '活动会话',
        modelRef: 'Mock/test-model',
        permissionMode: 'auto',
      });
      sessionId = session.id;
      const run = await storage.sessions.createRun({
        sessionId,
        kind: 'chat',
        model: 'Mock/test-model',
        permissionMode: 'auto',
      });
      runId = run.id;
      const turn = await storage.sessions.createTurn({ sessionId, runId, status: 'running' });
      turnId = turn.id;
      storage.approvals.create({
        id: approvalId,
        sessionId,
        runId,
        toolCallId: 'call-review-live',
        tool: 'run_command',
        args: { command: 'pnpm test' },
        purpose: '跑测试',
        command: 'pnpm test',
        risk: { level: 'medium', reasons: ['执行仓库代码'] },
        status: 'pending',
        createdAt: '2026-12-29T10:00:00.000Z',
        timeoutMs: 3_600_000_000,
      });
    } finally {
      storage.close();
    }

    const lock = acquireServerLock({ appHome: ctx.home, host: '127.0.0.1', port: 43213 });
    try {
      const model = new EvalScriptedModel([
        {
          content: reviewJson('buggy.py', null),
          usage: { inputTokens: 100, outputTokens: 20 },
        },
      ]);
      const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
      const code = await runCli(['review', 'buggy.py', '--json'], io, { createModel: () => model });
      expect(code).toBe(0);

      const inspect = createStorage({ dataDir: ctx.home, recoverOnOpen: false });
      try {
        expect(inspect.sessions.getRun(runId)?.status).toBe('running');
        expect(inspect.sessions.getTurn(turnId)?.status).toBe('running');
        expect(inspect.approvals.get(approvalId)?.status).toBe('pending');
        expect(inspect.sessions.listEvents(sessionId).some((event) => event.type === 'run.failed')).toBe(
          false,
        );
      } finally {
        inspect.close();
      }
    } finally {
      lock.release();
    }
  });
});
