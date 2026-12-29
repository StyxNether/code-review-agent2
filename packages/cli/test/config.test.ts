import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { runCli } from '../src/index.js';
import { createCliTestContext, FakeCliIo, writeTestModels } from './helpers.js';

describe('cra2 config commands', () => {
  it('prints a summary with masked keys and onboarding status', async () => {
    const ctx = createCliTestContext();
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    writeTestModels(ctx.home);
    const empty = await runCli(['config'], io);
    expect(empty).toBe(0);
    expect(io.stdoutText).toContain(`数据目录：${ctx.home}`);
    expect(io.stdoutText).toContain('配置状态：已就绪');
    expect(io.stdoutText).toContain('Mock');
    expect(io.stdoutText).not.toContain('sk-test-cli-mock-key');

    const emptyIo = new FakeCliIo({ env: { ...ctx.env, CRA2_HOME: path.join(ctx.root, 'empty') }, cwd: ctx.workspace });
    expect(await runCli(['config', 'show', '--json'], emptyIo)).toBe(0);
    const snapshot = JSON.parse(emptyIo.stdoutText) as {
      needs_onboarding: boolean;
      models: unknown;
    };
    expect(snapshot.needs_onboarding).toBe(true);
    expect(snapshot.models).toBeNull();
  });

  it('imports legacy ~/.cra/models.json without overwriting unless --overwrite', async () => {
    const ctx = createCliTestContext();
    const legacyHome = path.join(ctx.root, '.cra');
    mkdirSync(legacyHome, { recursive: true });
    writeFileSync(
      path.join(legacyHome, 'models.json'),
      JSON.stringify({
        providers: [
          {
            name: 'Legacy',
            base_url: 'http://127.0.0.1:2',
            api_key: 'legacy-test-key',
            models: ['legacy-model'],
          },
        ],
      }),
      'utf8',
    );
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'import'], io)).toBe(0);
    expect(io.stdoutText).toContain('已导入旧配置');
    expect(existsSync(path.join(ctx.home, 'models.json'))).toBe(true);
    const imported = JSON.parse(readFileSync(path.join(ctx.home, 'models.json'), 'utf8')) as {
      default: string;
    };
    expect(imported.default).toBe('Legacy/legacy-model');

    const again = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'import'], again)).toBe(1);
    expect(again.stderrText).toContain('--overwrite');
    const overwrite = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'import', '--overwrite'], overwrite)).toBe(0);
  });

  it('probes connectivity through the injected probe API and maps status to exit codes', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    const seen: string[] = [];
    const okIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(['config', 'test'], okIo, {
      probe: async (resolved) => {
        seen.push(resolved.modelRef);
        return { status: 'ok', detail: '', model: resolved.model, modelRef: resolved.modelRef };
      },
    });
    expect(code).toBe(0);
    expect(okIo.stdoutText).toContain('连通性正常');
    expect(seen).toEqual(['Mock/test-model']);

    const failIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const failCode = await runCli(['config', 'test', '--json'], failIo, {
      probe: async (resolved) => ({
        status: 'auth',
        detail: 'unauthorized',
        model: resolved.model,
        modelRef: resolved.modelRef,
      }),
    });
    expect(failCode).toBe(1);
    expect(JSON.parse(failIo.stdoutText)).toMatchObject({ status: 'auth', detail: 'unauthorized' });
  });

  it('prints guidance and exits 2 when no usable configuration exists', async () => {
    const ctx = createCliTestContext();
    const io = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    const code = await runCli(['config', 'test'], io);
    expect(code).toBe(2);
    expect(io.stderrText).toContain('cra2 serve');
    expect(io.stderrText).toContain('config import');
  });

  it('supports minimal set for default model and permissionMode with validation', async () => {
    const ctx = createCliTestContext();
    writeTestModels(ctx.home);
    const modelsPath = path.join(ctx.home, 'models.json');
    const models = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
      default: string;
      providers: Array<{ models: string[] }>;
    };
    models.providers[0]!.models.push('second-model');
    writeFileSync(modelsPath, JSON.stringify(models), 'utf8');

    const okIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'set', 'default', 'Mock/second-model'], okIo)).toBe(0);
    expect(okIo.stdoutText).toContain('Mock/second-model');
    expect((JSON.parse(readFileSync(modelsPath, 'utf8')) as { default: string }).default).toBe(
      'Mock/second-model',
    );

    const badIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'set', 'default', 'Mock/missing'], badIo)).toBe(2);
    expect(badIo.stderrText).toContain('不在供应商');

    const modeIo = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'set', 'permissionMode', 'auto'], modeIo)).toBe(0);
    const settings = JSON.parse(readFileSync(path.join(ctx.home, 'settings.json'), 'utf8')) as {
      permissionMode: string;
    };
    expect(settings.permissionMode).toBe('auto');

    const badMode = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'set', 'permissionMode', 'never'], badMode)).toBe(2);

    const setHelp = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'set', '--help'], setHelp)).toBe(0);
    expect(setHelp.stdoutText).toContain('用法：cra2 config');
    const extra = new FakeCliIo({ env: ctx.env, cwd: ctx.workspace });
    expect(await runCli(['config', 'import', 'extra'], extra)).toBe(2);
    expect(extra.stderrText).toContain('不接受位置参数');
  });

  it('supports global --version and --help', async () => {
    const io = new FakeCliIo();
    expect(await runCli(['--version'], io)).toBe(0);
    expect(io.stdoutText).toMatch(/^cra2 \d+\.\d+\.\d+/);
    const helpIo = new FakeCliIo();
    expect(await runCli(['--help'], helpIo)).toBe(0);
    expect(helpIo.stdoutText).toContain('cra2 review');
    expect(helpIo.stdoutText).toContain('cra2 uninstall');
    const unknown = new FakeCliIo();
    expect(await runCli(['bogus'], unknown)).toBe(2);
    expect(unknown.stderrText).toContain('未知命令');
  });
});
