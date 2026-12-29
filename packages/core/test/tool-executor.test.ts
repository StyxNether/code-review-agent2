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
      executor.execute({ ...baseRequest, tool: readTool as ToolDef<unknown>, rawArgs: { id: 'a' }, toolCallId: 'c1' }),
      executor.execute({ ...baseRequest, tool: readTool as ToolDef<unknown>, rawArgs: { id: 'b' }, toolCallId: 'c2' }),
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
        tool: writeTool as ToolDef<unknown>,
        rawArgs: { path: 'same.txt' },
        toolCallId: 'w1',
      }),
      executor.execute({
        ...baseRequest,
        tool: writeTool as ToolDef<unknown>,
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
        tool: writeTool as ToolDef<unknown>,
        rawArgs: { path: 'one.txt' },
        toolCallId: 'w3',
      }),
      executor.execute({
        ...baseRequest,
        tool: writeTool as ToolDef<unknown>,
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
        tool: commandTool as ToolDef<unknown>,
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
    } finally {
      storage.close();
    }
  });
});
