import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import {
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
});
