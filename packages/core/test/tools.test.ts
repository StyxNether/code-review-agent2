import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  createBuiltinTools,
  createCommandRunner,
  createConfigService,
  createStorage,
  createToolRegistry,
  createWorkspace,
  finalizeToolResult,
  ReadTracker,
  truncateToolContent,
  type ToolContext,
  type ToolDef,
} from '../src/index.js';
import { makeTempDir, makeWorkspace, writeText } from './helpers.js';

describe('tool registry', () => {
  it('registers built-in tools in deterministic order', () => {
    const registry = createToolRegistry(createBuiltinTools());
    expect(registry.list().map((tool) => tool.name)).toEqual([
      'read_file',
      'write_file',
      'edit_file',
      'apply_patch',
      'list_dir',
      'glob',
      'grep',
      'run_command',
      'update_plan',
      'memory_search',
      'remember',
    ]);
    expect(registry.has('read_file')).toBe(true);
    expect(registry.has('nope')).toBe(false);
  });

  it('returns structured errors for unknown tools, invalid args and handler exceptions', async () => {
    const { workspace, dataDir } = makeWorkspace('tools-errors');
    const registry = createToolRegistry(createBuiltinTools());
    const ctx: ToolContext = { sessionId: 's1', workspace, dataDir };
    const unknown = await registry.execute('nope', {}, ctx);
    expect(unknown.ok).toBe(false);
    expect(unknown.content).toContain('未知工具');
    const invalid = await registry.execute('read_file', { path: '' }, ctx);
    expect(invalid.ok).toBe(false);
    expect(invalid.content).toContain('参数校验失败');

    const throwing: ToolDef<{ x: number }> = {
      name: 'boom',
      description: 'throws',
      parameters: { safeParse: () => ({ success: true, data: { x: 1 } }) } as never,
      kind: 'read',
      async handler() {
        throw new Error('kaboom');
      },
    };
    const custom = createToolRegistry([throwing as unknown as ToolDef<never>]);
    const thrown = await custom.execute('boom', { x: 1 }, ctx);
    expect(thrown.ok).toBe(false);
    expect(thrown.content).toContain('执行异常');
    expect(thrown.content).toContain('kaboom');
  });
});

describe('built-in tools end-to-end', () => {
  it('runs file, search and command tools through the registry', async () => {
    const { root, dataDir, workspace } = makeWorkspace('tools-e2e');
    const storage = createStorage({ dataDir });
    try {
      const tracker = new ReadTracker();
      const commandRunner = createCommandRunner({ workspace, dataDir, env: process.env });
      const registry = createToolRegistry(createBuiltinTools());
      const ctx: ToolContext = {
        sessionId: 's1',
        runId: 'r1',
        turnId: 't1',
        toolCallId: 'call-1',
        workspace,
        dataDir,
        tracker,
        snapshots: storage.snapshots,
        patchJournals: storage.patchJournals,
        commandRunner,
      };

      const created = await registry.execute('write_file', { path: 'src/app.ts', content: 'const a = 1;\n' }, ctx);
      expect(created.ok).toBe(true);
      expect(readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toBe('const a = 1;\n');

      const read = await registry.execute('read_file', { path: 'src/app.ts' }, ctx);
      expect(read.ok).toBe(true);
      expect(read.content).toContain('const a = 1;');

      const edited = await registry.execute(
        'edit_file',
        { path: 'src/app.ts', old_string: 'const a = 1;', new_string: 'const a = 2;' },
        ctx,
      );
      expect(edited.ok).toBe(true);
      expect(readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toBe('const a = 2;\n');

      const patched = await registry.execute(
        'apply_patch',
        {
          patch: [
            '*** Begin Patch',
            '*** Update File: src/app.ts',
            '@@',
            '-const a = 2;',
            '+const a = 3;',
            '*** Add File: src/b.ts',
            '+export const b = 4;',
            '*** End Patch',
          ].join('\n'),
        },
        ctx,
      );
      expect(patched.ok).toBe(true);
      expect(readFileSync(path.join(root, 'src/app.ts'), 'utf8')).toBe('const a = 3;\n');
      expect(readFileSync(path.join(root, 'src/b.ts'), 'utf8')).toBe('export const b = 4;\n');

      const listed = await registry.execute('list_dir', { path: 'src' }, ctx);
      expect(listed.ok).toBe(true);
      expect(listed.content).toContain('app.ts');
      expect(listed.content).toContain('b.ts');

      const globbed = await registry.execute('glob', { pattern: '**/*.ts' }, ctx);
      expect(globbed.ok).toBe(true);
      expect(globbed.content).toContain('src/app.ts');

      const grepped = await registry.execute('grep', { pattern: 'const a = 3' }, ctx);
      expect(grepped.ok).toBe(true);
      expect(grepped.content).toContain('src/app.ts:1:const a = 3;');

      const ran = await registry.execute(
        'run_command',
        { command: 'echo registry-ok', purpose: 'verify command tool' },
        ctx,
      );
      expect(ran.ok).toBe(true);
      expect(ran.content).toContain('registry-ok');
    } finally {
      storage.close();
    }
  });

  it('wires timeout sources into the default run_command runner', async () => {
    const { workspace, dataDir } = makeWorkspace('tools-timeout');
    const registry = createToolRegistry(createBuiltinTools());
    const started = Date.now();
    const result = await registry.execute(
      'run_command',
      { command: 'sleep 10', purpose: 'timeout wiring' },
      {
        sessionId: 's1',
        workspace,
        dataDir,
        env: process.env,
        timeoutSources: { settingsTimeoutMs: 250 },
      },
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('超时');
    expect(Date.now() - started).toBeLessThan(5000);
  });

  it('requires an injected env or commandRunner for run_command', async () => {
    const { workspace, dataDir } = makeWorkspace('tools-noenv');
    const registry = createToolRegistry(createBuiltinTools());
    const result = await registry.execute(
      'run_command',
      { command: 'echo hi', purpose: 'test' },
      { sessionId: 's1', workspace, dataDir },
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('env');
  });

  it('reports missing patch journal storage for apply_patch', async () => {
    const { workspace, dataDir } = makeWorkspace('tools-nojournal');
    const registry = createToolRegistry(createBuiltinTools());
    const result = await registry.execute(
      'apply_patch',
      { patch: '*** Begin Patch\n*** Add File: a.txt\n+x\n*** End Patch' },
      { sessionId: 's1', workspace, dataDir },
    );
    expect(result.ok).toBe(false);
    expect(result.content).toContain('patch journal');
  });
});

describe('tool output truncation and artifacts', () => {
  it('truncates oversized content head+tail and spills the full text to artifacts', () => {
    const { dataDir } = makeWorkspace('tools-artifacts');
    const content = `${'a'.repeat(50_000)}${'b'.repeat(50_000)}`;
    const truncated = truncateToolContent(content, 1024);
    expect(truncated.truncated).toBe(true);
    expect(truncated.content).toContain('输出已截断');
    expect(Buffer.byteLength(truncated.content, 'utf8')).toBeLessThan(1500);

    const result = finalizeToolResult(
      { ok: true, content },
      { dataDir, sessionId: 'sess/1', callId: 'call:1' },
    );
    expect(result.truncated).toBe(true);
    expect(result.fullOutputPath).toBeTruthy();
    expect(existsSync(result.fullOutputPath as string)).toBe(true);
    expect(readFileSync(result.fullOutputPath as string, 'utf8')).toBe(content);
    expect(result.fullOutputPath).toContain(path.join('artifacts', 'sess_1'));
  });

  it('leaves small results untouched', () => {
    const { dataDir } = makeWorkspace('tools-small');
    const result = finalizeToolResult(
      { ok: true, content: 'small' },
      { dataDir, sessionId: 's1', callId: 'c1' },
    );
    expect(result).toEqual({ ok: true, content: 'small' });
  });
});

describe('config explicit command timeout', () => {
  it('returns command.timeoutMs only when explicitly present in settings.json', () => {
    const appHome = makeTempDir('config-timeout');
    const service = createConfigService({ appHome, env: {} });
    expect(service.getExplicitCommandTimeoutMs()).toBeUndefined();
    service.writeSettings({ permissionMode: 'auto' });
    expect(service.getExplicitCommandTimeoutMs()).toBeUndefined();
    service.writeSettings({ permissionMode: 'auto', command: { timeoutMs: 5_000 } });
    expect(service.getExplicitCommandTimeoutMs()).toBe(5_000);
  });
});

describe('workspace creation helper sanity', () => {
  it('creates a workspace bound to an existing root', () => {
    const root = makeTempDir('ws-helper');
    writeText(root, 'a.txt', 'x');
    const workspace = createWorkspace({ root });
    expect(workspace.resolve('a.txt').insideWorkspace).toBe(true);
  });
});
