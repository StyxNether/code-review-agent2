import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
  createBuiltinTools,
  createPermissionEngine,
  createStorage,
  createToolExecutor,
  type ToolDef,
} from '../src/index.js';
import { makeWorkspace } from './helpers.js';

const delay = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

describe('unified ToolExecutor', () => {
  it('runs read-only tools in parallel and serializes writes to the same path', async () => {
    const ws = makeWorkspace('executor');
    const permission = createPermissionEngine({ workspace: ws.workspace });
    const executor = createToolExecutor();
    const events: Array<{ type: string; data: unknown }> = [];
    const emit = async (event: { type: string; data: unknown }): Promise<void> => {
      events.push(event);
    };
    let readActive = 0;
    let readMax = 0;
    const readTool: ToolDef<{ id: string }> = {
      name: 'custom_read',
      description: 'read',
      parameters: z.object({ id: z.string() }).strict(),
      kind: 'read',
      async handler(args) {
        readActive += 1;
        readMax = Math.max(readMax, readActive);
        await delay(30);
        readActive -= 1;
        return { ok: true, content: `read:${args.id}` };
      },
    };
    const baseRequest = {
      sessionId: 's1',
      toolCallId: 'call',
      workspace: ws.workspace,
      dataDir: ws.dataDir,
      permission,
      mode: 'auto' as const,
      emitDurable: emit,
    };
    const [r1, r2] = await Promise.all([
      executor.execute({ ...baseRequest, tool: readTool, rawArgs: { id: 'a' }, toolCallId: 'c1' }),
      executor.execute({ ...baseRequest, tool: readTool, rawArgs: { id: 'b' }, toolCallId: 'c2' }),
    ]);
    expect(r1.result.ok).toBe(true);
    expect(r2.result.ok).toBe(true);
    expect(readMax).toBe(2);
    expect(events.filter((event) => event.type === 'tool.started')).toHaveLength(2);
    expect(events.filter((event) => event.type === 'tool.completed')).toHaveLength(2);

    events.length = 0;
    let writeActive = 0;
    let writeMax = 0;
    const writeTool: ToolDef<{ path: string }> = {
      name: 'write_file',
      description: 'write',
      parameters: z.object({ path: z.string() }).strict(),
      kind: 'mutate',
      async handler(args) {
        writeActive += 1;
        writeMax = Math.max(writeMax, writeActive);
        await delay(30);
        writeActive -= 1;
        return { ok: true, content: `wrote:${args.path}` };
      },
    };
    await Promise.all([
      executor.execute({
        ...baseRequest,
        tool: writeTool,
        rawArgs: { path: 'same.txt' },
        toolCallId: 'w1',
      }),
      executor.execute({
        ...baseRequest,
        tool: writeTool,
        rawArgs: { path: 'same.txt' },
        toolCallId: 'w2',
      }),
    ]);
    expect(writeMax).toBe(1);

    writeActive = 0;
    writeMax = 0;
    await Promise.all([
      executor.execute({
        ...baseRequest,
        tool: writeTool,
        rawArgs: { path: 'one.txt' },
        toolCallId: 'w3',
      }),
      executor.execute({
        ...baseRequest,
        tool: writeTool,
        rawArgs: { path: 'two.txt' },
        toolCallId: 'w4',
      }),
    ]);
    expect(writeMax).toBe(2);
  });

  it('masks persisted output/events for credential-touching run_command calls', async () => {
    const ws = makeWorkspace('executor-credential-cmd');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({
        store: storage.approvals,
        workspace: ws.workspace,
      });
      const executor = createToolExecutor();
      const events: Array<{ type: string; data: unknown }> = [];
      const commandTool: ToolDef<{ command: string; purpose: string; cwd?: string }> = {
        name: 'run_command',
        description: 'fake command',
        parameters: z
          .object({ command: z.string(), purpose: z.string(), cwd: z.string().optional() })
          .strict(),
        kind: 'execute',
        async handler() {
          return { ok: true, content: 'API_KEY=super-secret-value\n' };
        },
      };
      const outcome = await executor.execute({
        tool: commandTool,
        rawArgs: { command: 'cat .env', purpose: '读取配置' },
        sessionId: 's1',
        toolCallId: 'cmd-cred',
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        permission,
        mode: 'full',
        approvals: async () => ({ allow: true, scope: 'once' }),
        emitDurable: async (event) => {
          events.push(event);
        },
      });
      expect(outcome.credential).toBe(true);
      expect(outcome.result.content).toContain('super-secret-value');
      expect(outcome.persistedContent).not.toContain('super-secret-value');
      expect(outcome.persistedContent).toContain('***');
      expect(JSON.stringify(events)).not.toContain('super-secret-value');
      expect(storage.approvals.list({ sessionId: 's1' })[0]?.status).toBe('approved');
    } finally {
      storage.close();
    }
  });

  it('masks obvious secrets in persisted output and artifacts for non-credential tools', async () => {
    const ws = makeWorkspace('executor-noncred-mask');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({
        store: storage.approvals,
        workspace: ws.workspace,
      });
      const executor = createToolExecutor();
      const makeCommandTool = (content: string): ToolDef<{ command: string; purpose: string }> => ({
        name: 'run_command',
        description: 'fake command',
        parameters: z.object({ command: z.string(), purpose: z.string() }).strict(),
        kind: 'execute',
        async handler() {
          return { ok: true, content };
        },
      });
      const events: Array<{ type: string; data: unknown }> = [];
      const outcome = await executor.execute({
        tool: makeCommandTool('命令：echo hello\nsk-abc12345\napi_key=supersecret\n'),
        rawArgs: { command: 'echo hello', purpose: '回声测试' },
        sessionId: 's1',
        toolCallId: 'cmd-plain',
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        permission,
        mode: 'auto',
        emitDurable: async (event) => {
          events.push(event);
        },
      });
      expect(outcome.credential).toBe(false);
      expect(outcome.result.content).toContain('sk-abc12345');
      expect(outcome.persistedContent).not.toContain('sk-abc12345');
      expect(outcome.persistedContent).toContain('sk-***');
      expect(outcome.persistedContent).not.toContain('supersecret');
      expect(outcome.persistedContent).toContain('api_key=***');
      expect(JSON.stringify(events)).not.toContain('sk-abc12345');
      expect(JSON.stringify(events)).not.toContain('supersecret');

      const large = await executor.execute({
        tool: makeCommandTool(`sk-abc12345\n${'x'.repeat(70_000)}\napi_key=supersecret\n`),
        rawArgs: { command: 'echo hello', purpose: '大输出测试' },
        sessionId: 's1',
        toolCallId: 'cmd-large-plain',
        workspace: ws.workspace,
        dataDir: ws.dataDir,
        permission,
        mode: 'auto',
        emitDurable: async () => undefined,
      });
      expect(large.credential).toBe(false);
      expect(large.result.truncated).toBe(true);
      expect(large.result.fullOutputPath).toBeTruthy();
      const artifact = readFileSync(large.result.fullOutputPath as string, 'utf8');
      expect(artifact).not.toContain('sk-abc12345');
      expect(artifact).not.toContain('supersecret');
      expect(artifact).toContain('sk-***');
      expect(large.persistedContent).not.toContain('sk-abc12345');
      expect(large.persistedContent).not.toContain('supersecret');
    } finally {
      storage.close();
    }
  });

  it('masks credential-touching oversized artifacts and surfaces artifact spill failures', async () => {
    const ws = makeWorkspace('executor-cred-sink');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({
        store: storage.approvals,
        workspace: ws.workspace,
      });
      const diagnostics: Array<{ message: string; error: unknown }> = [];
      const executor = createToolExecutor({
        onDiagnostic: (message, error) => diagnostics.push({ message, error }),
      });
      const commandTool: ToolDef<{ command: string; purpose: string }> = {
        name: 'run_command',
        description: 'fake command',
        parameters: z.object({ command: z.string(), purpose: z.string() }).strict(),
        kind: 'execute',
        async handler() {
          return { ok: true, content: `API_KEY=credential-secret\n${'x'.repeat(70_000)}` };
        },
      };
      const run = (callId: string) =>
        executor.execute({
          tool: commandTool,
          rawArgs: { command: 'cat .env', purpose: '读取配置' },
          sessionId: 's1',
          toolCallId: callId,
          workspace: ws.workspace,
          dataDir: ws.dataDir,
          permission,
          mode: 'full',
          approvals: async () => ({ allow: true, scope: 'once' }),
          emitDurable: async () => undefined,
        });
      const success = await run('cred-artifact-ok');
      expect(success.credential).toBe(true);
      expect(success.result.fullOutputPath).toBeTruthy();
      const artifact = readFileSync(success.result.fullOutputPath as string, 'utf8');
      expect(artifact).not.toContain('credential-secret');
      expect(artifact).toContain('API_KEY=***');
      expect(success.persistedContent).not.toContain('credential-secret');
      expect(diagnostics).toHaveLength(0);

      // Replace the artifacts directory with a regular file so the spill fails.
      rmSync(path.join(ws.dataDir, 'artifacts'), { recursive: true, force: true });
      writeFileSync(path.join(ws.dataDir, 'artifacts'), 'blocked', 'utf8');
      const failed = await run('cred-artifact-fail');
      expect(failed.result.truncated).toBe(true);
      expect(failed.result.fullOutputPath).toBeUndefined();
      expect(failed.result.content).toContain('完整输出保存失败，仅返回截断内容');
      expect(failed.persistedContent).not.toContain('credential-secret');
      expect(diagnostics).toHaveLength(1);
      expect(diagnostics[0]?.message).toBe('完整输出保存失败，仅返回截断内容');
    } finally {
      storage.close();
    }
  });

  it('generates real unified diff previews for write/edit approvals and clamps long diffs', async () => {
    const ws = makeWorkspace('executor-preview');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({
        store: storage.approvals,
        workspace: ws.workspace,
      });
      const executor = createToolExecutor();
      const tools = createBuiltinTools() as unknown as ToolDef<unknown>[];
      const toolFor = (name: string): ToolDef<unknown> => {
        const tool = tools.find((item) => item.name === name);
        if (tool === undefined) {
          throw new Error(`missing tool: ${name}`);
        }
        return tool;
      };
      const previewFor = async (
        toolName: string,
        rawArgs: Record<string, unknown>,
      ): Promise<{ kind: string; content: string } | undefined> => {
        const events: Array<{ type: string; data: unknown }> = [];
        await executor.execute({
          tool: toolFor(toolName),
          rawArgs,
          sessionId: 'sess-preview',
          toolCallId: `call-${toolName}`,
          workspace: ws.workspace,
          dataDir: ws.dataDir,
          permission,
          mode: 'ask',
          approvals: async () => ({ allow: false, scope: 'once', reason: '仅检查预览' }),
          emitDurable: async (event) => {
            events.push(event);
          },
        });
        const requested = events.find((event) => event.type === 'approval.requested');
        return (requested?.data as { preview?: { kind: string; content: string } } | undefined)?.preview;
      };

      const writePreview = await previewFor('write_file', {
        path: 'src/new.ts',
        content: 'line1\nline2\n',
      });
      expect(writePreview?.kind).toBe('diff');
      expect(writePreview?.content).toBe(
        '--- src/new.ts\n+++ src/new.ts\n@@ -0,0 +1,2 @@\n+line1\n+line2\n',
      );

      const editPreview = await previewFor('edit_file', {
        path: 'src/edit.ts',
        old_string: 'a\nb\nc\n',
        new_string: 'a\nB\nc\n',
      });
      expect(editPreview?.kind).toBe('diff');
      expect(editPreview?.content).toBe(
        '--- src/edit.ts\n+++ src/edit.ts\n@@ -1,3 +1,3 @@\n a\n-b\n+B\n c\n',
      );

      const deletePreview = await previewFor('edit_file', {
        path: 'src/remove.ts',
        old_string: 'bye\nnow\n',
        new_string: '',
      });
      expect(deletePreview?.kind).toBe('diff');
      expect(deletePreview?.content).toBe(
        '--- src/remove.ts\n+++ src/remove.ts\n@@ -1,2 +0,0 @@\n-bye\n-now\n',
      );

      const longContent = `${Array.from({ length: 1000 }, (_, index) => `line ${String(index + 1)}`).join('\n')}\n`;
      const truncPreview = await previewFor('write_file', {
        path: 'src/long.ts',
        content: longContent,
      });
      expect(truncPreview?.kind).toBe('diff');
      expect(truncPreview?.content.startsWith('--- src/long.ts\n+++ src/long.ts\n@@ -0,0 +1,1000 @@\n')).toBe(
        true,
      );
      expect(truncPreview?.content).toContain('…[preview truncated]');
      expect(truncPreview?.content.length ?? 0).toBeLessThanOrEqual(4000 + 32);

      // Single-line oversized content keeps its prefix instead of dropping the
      // only changed line.
      const singleLinePreview = await previewFor('write_file', {
        path: 'src/min.js',
        content: 'x'.repeat(6000),
      });
      expect(singleLinePreview?.kind).toBe('diff');
      expect(singleLinePreview?.content.startsWith('--- src/min.js\n+++ src/min.js\n@@')).toBe(true);
      expect(singleLinePreview?.content).toContain(`+${'x'.repeat(100)}`);
      expect(singleLinePreview?.content).toContain('…[preview truncated]');
      expect(singleLinePreview?.content.length ?? 0).toBeLessThanOrEqual(4000 + 32);

      // Long old/new edit fragments keep prefixes of both removal and addition.
      const longEditPreview = await previewFor('edit_file', {
        path: 'src/long-edit.ts',
        old_string: 'o'.repeat(2500),
        new_string: 'n'.repeat(2500),
      });
      expect(longEditPreview?.kind).toBe('diff');
      expect(longEditPreview?.content).toContain(`-${'o'.repeat(100)}`);
      expect(longEditPreview?.content).toContain(`+${'n'.repeat(100)}`);
      expect(longEditPreview?.content).toContain('…[preview truncated]');
      expect(longEditPreview?.content.length ?? 0).toBeLessThanOrEqual(4000 + 32);

      // Content without a trailing newline keeps the unified-diff marker for
      // both added and edited/deleted sides.
      const noNewlineWrite = await previewFor('write_file', {
        path: 'src/nonl.ts',
        content: 'line1\nline2',
      });
      expect(noNewlineWrite?.kind).toBe('diff');
      expect(noNewlineWrite?.content).toBe(
        '--- src/nonl.ts\n+++ src/nonl.ts\n@@ -0,0 +1,2 @@\n+line1\n+line2\n\\ No newline at end of file\n',
      );
      const noNewlineEdit = await previewFor('edit_file', {
        path: 'src/nonl-edit.ts',
        old_string: 'a\nb',
        new_string: 'a\nB',
      });
      expect(noNewlineEdit?.kind).toBe('diff');
      expect(noNewlineEdit?.content).toBe(
        '--- src/nonl-edit.ts\n+++ src/nonl-edit.ts\n@@ -1,2 +1,2 @@\n a\n-b\n\\ No newline at end of file\n+B\n\\ No newline at end of file\n',
      );

      // Truncating a long no-newline preview preserves the trailing marker.
      const longNoNewline = Array.from({ length: 1000 }, (_, index) => `line ${String(index + 1)}`).join('\n');
      const truncatedNoNewline = await previewFor('write_file', {
        path: 'src/long-nonl.ts',
        content: longNoNewline,
      });
      expect(truncatedNoNewline?.kind).toBe('diff');
      expect(truncatedNoNewline?.content).toContain('…[preview truncated]');
      expect(truncatedNoNewline?.content.endsWith('\n\\ No newline at end of file\n')).toBe(true);
      expect(truncatedNoNewline?.content.length ?? 0).toBeLessThanOrEqual(4000 + 32);

      // Oversized inputs skip diffing and return a readable omitted hint.
      const hugeWrite = await previewFor('write_file', {
        path: 'src/huge.ts',
        content: 'x'.repeat(256 * 1024 + 1),
      });
      expect(hugeWrite?.kind).toBe('diff');
      expect(hugeWrite?.content).toBe('（变更内容过大，已省略预览）');
      const hugeEdit = await previewFor('edit_file', {
        path: 'src/huge-edit.ts',
        old_string: 'line\n'.repeat(2100),
        new_string: 'changed\n'.repeat(2100),
      });
      expect(hugeEdit?.kind).toBe('diff');
      expect(hugeEdit?.content).toBe('（变更内容过大，已省略预览）');
    } finally {
      storage.close();
    }
  });
});
