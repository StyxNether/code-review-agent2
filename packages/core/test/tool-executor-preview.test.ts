import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createTwoFilesPatch } from 'diff';
import type * as DiffModule from 'diff';
import { z } from 'zod';
import {
  createPermissionEngine,
  createStorage,
  createToolExecutor,
  type ToolDef,
} from '../src/index.js';
import { makeWorkspace } from './helpers.js';

vi.mock('diff', async (importOriginal) => {
  const actual = await importOriginal<typeof DiffModule>();
  return {
    ...actual,
    createTwoFilesPatch: vi.fn(actual.createTwoFilesPatch),
  };
});

const diffSpy = vi.mocked(createTwoFilesPatch);

const writeTool: ToolDef<{ path: string; content: string }> = {
  name: 'write_file',
  description: 'write',
  parameters: z.object({ path: z.string(), content: z.string() }).strict(),
  kind: 'mutate',
  async handler() {
    return { ok: true, content: 'written' };
  },
};

describe('approval diff preview cost controls', () => {
  beforeEach(() => {
    diffSpy.mockClear();
  });

  it('does not compute unified diffs when permission does not ask (full mode)', async () => {
    const ws = makeWorkspace('executor-preview-full');
    const permission = createPermissionEngine({ workspace: ws.workspace });
    const executor = createToolExecutor();
    const outcome = await executor.execute({
      tool: writeTool,
      rawArgs: { path: 'full.txt', content: 'line1\nline2' },
      sessionId: 'sess-preview-full',
      toolCallId: 'call-preview-full',
      workspace: ws.workspace,
      dataDir: ws.dataDir,
      permission,
      mode: 'full',
      emitDurable: () => undefined,
    });
    expect(outcome.result.ok).toBe(true);
    expect(diffSpy).not.toHaveBeenCalled();
  });

  it('bounds diff computation with a timeout and falls back when it aborts', async () => {
    const ws = makeWorkspace('executor-preview-timeout');
    const storage = createStorage({ dataDir: ws.dataDir });
    try {
      const permission = createPermissionEngine({
        store: storage.approvals,
        workspace: ws.workspace,
      });
      const executor = createToolExecutor();
      const events: Array<{ type: string; data: unknown }> = [];
      const previewFor = async (content: string): Promise<{ kind: string; content: string } | undefined> => {
        events.length = 0;
        await executor.execute({
          tool: writeTool,
          rawArgs: { path: 'timeout.txt', content },
          sessionId: 'sess-preview-timeout',
          toolCallId: 'call-preview-timeout',
          workspace: ws.workspace,
          dataDir: ws.dataDir,
          permission,
          mode: 'ask',
          approvals: async () => ({ allow: false, scope: 'once', reason: '仅检查预览' }),
          emitDurable: (event) => {
            events.push(event);
          },
        });
        const requested = events.find((event) => event.type === 'approval.requested');
        return (requested?.data as { preview?: { kind: string; content: string } } | undefined)?.preview;
      };

      const small = await previewFor('line1\nline2');
      expect(small?.content).toContain('--- timeout.txt');
      expect(diffSpy).toHaveBeenCalledTimes(1);
      const firstCall = diffSpy.mock.calls[0] as unknown as
        | [unknown, unknown, unknown, unknown, unknown, unknown, { context?: number; timeout?: number } | undefined]
        | undefined;
      const options = firstCall?.[6];
      expect(options).toMatchObject({ context: 3 });
      expect(typeof options?.timeout).toBe('number');
      expect(options?.timeout ?? 0).toBeGreaterThan(0);

      // Simulate the diff library aborting on timeout/max edit length.
      diffSpy.mockImplementationOnce(() => undefined as unknown as string);
      const aborted = await previewFor('line1\nline3');
      expect(aborted?.content).toBe('（变更内容过大，已省略预览）');

      // Oversized inputs never reach the diff library.
      diffSpy.mockClear();
      const oversized = await previewFor('x'.repeat(256 * 1024 + 1));
      expect(oversized?.content).toBe('（变更内容过大，已省略预览）');
      expect(diffSpy).not.toHaveBeenCalled();
    } finally {
      storage.close();
    }
  });
});
