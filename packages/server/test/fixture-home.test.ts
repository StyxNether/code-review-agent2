import { existsSync, mkdirSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  E2E_HOME_PREFIX,
  E2E_WORKSPACE_PREFIX,
  isProcessAlive,
  isSafeE2EHomeRoot,
  isSafeE2ERoot,
  prepareFixtureRoot,
  removeFixtureRoot,
  runFixtureServer,
  sweepFixtureRoots,
} from '../../../e2e/fixture-home.mjs';
import { createTempRoot } from './helpers.js';

const baseTmpDir = path.resolve(tmpdir());

describe('e2e fixture home whitelist', () => {
  it('accepts only cra2-e2e-home-* direct children of tmpdir', () => {
    const safe = path.join(baseTmpDir, `${E2E_HOME_PREFIX}123-abc`);
    expect(isSafeE2EHomeRoot(safe)).toBe(true);

    const rejected = [
      '',
      '   ',
      `${E2E_HOME_PREFIX}123-abc`,
      path.join(baseTmpDir, '..', `${E2E_HOME_PREFIX}123-abc`),
      path.join(baseTmpDir, 'nested', `${E2E_HOME_PREFIX}123-abc`),
      path.join(baseTmpDir, `${E2E_HOME_PREFIX}123-abc`, 'child'),
      path.join(baseTmpDir, 'other-dir'),
      baseTmpDir,
      `${safe}\0`,
    ];
    for (const candidate of rejected) {
      expect(isSafeE2EHomeRoot(candidate), candidate).toBe(false);
    }
  });

  it('handles Windows path casing case-insensitively', () => {
    const safe = path.join(baseTmpDir, `${E2E_HOME_PREFIX}9-upper`);
    if (process.platform === 'win32') {
      expect(isSafeE2EHomeRoot(safe.toUpperCase())).toBe(true);
      expect(
        isSafeE2EHomeRoot(path.join(baseTmpDir.toUpperCase(), `${E2E_HOME_PREFIX}9-x`)),
      ).toBe(true);
    } else {
      expect(isSafeE2EHomeRoot(safe.toUpperCase())).toBe(false);
    }
  });

  it('rejects unsafe roots without deleting them', () => {
    const { root: allowed } = createTempRoot();
    const { root: outsideParent } = createTempRoot();
    const logs: string[] = [];
    const log = (text: string): void => {
      logs.push(text);
    };

    const wrongName = path.join(allowed, 'not-a-fixture-home');
    mkdirSync(wrongName);
    writeFileSync(path.join(wrongName, 'keep.txt'), 'keep');
    expect(removeFixtureRoot(wrongName, { tmpDir: allowed, log })).toBe(false);
    expect(existsSync(path.join(wrongName, 'keep.txt'))).toBe(true);

    const outside = path.join(outsideParent, `${E2E_HOME_PREFIX}123-abc`);
    mkdirSync(outside);
    writeFileSync(path.join(outside, 'keep.txt'), 'keep');
    expect(removeFixtureRoot(outside, { tmpDir: allowed, log })).toBe(false);
    expect(existsSync(path.join(outside, 'keep.txt'))).toBe(true);
    expect(logs.length).toBeGreaterThan(0);
  });

  it('ignores an unsafe CRA2_E2E_HOME and creates a per-pid temp root', () => {
    const { root: allowed } = createTempRoot();
    const { root: outside } = createTempRoot();
    const logs: string[] = [];
    const sentinel = path.join(outside, 'keep.txt');
    writeFileSync(sentinel, 'keep');

    const prepared = prepareFixtureRoot(outside, {
      tmpDir: allowed,
      pid: 4242,
      log: (text) => logs.push(text),
    });
    expect(prepared.source).toBe('created');
    expect(prepared.root).not.toBe(outside);
    expect(prepared.root.startsWith(path.join(allowed, `${E2E_HOME_PREFIX}4242-`))).toBe(true);
    expect(existsSync(prepared.home)).toBe(true);
    expect(existsSync(sentinel)).toBe(true);
    expect(logs.some((text) => text.includes('忽略不安全的 CRA2_E2E_HOME'))).toBe(true);
    expect(removeFixtureRoot(prepared.root, { tmpDir: allowed })).toBe(true);
    expect(existsSync(prepared.root)).toBe(false);
  });

  it('resets a valid configured root and cleans up after startup failure', async () => {
    const { root: allowed } = createTempRoot();
    const configured = path.join(allowed, `${E2E_HOME_PREFIX}777-valid`);
    mkdirSync(configured);
    writeFileSync(path.join(configured, 'stale.txt'), 'stale');

    const prepared = prepareFixtureRoot(configured, { tmpDir: allowed, pid: 1 });
    expect(prepared.source).toBe('env');
    expect(prepared.root).toBe(configured);
    expect(existsSync(path.join(configured, 'stale.txt'))).toBe(false);
    expect(existsSync(prepared.home)).toBe(true);
    expect(removeFixtureRoot(prepared.root, { tmpDir: allowed })).toBe(true);

    const events: string[] = [];
    const hooks = new Map<string, () => void>();
    let startRoot = '';
    const startError = new Error('start failed');
    await expect(
      runFixtureServer({
        configured: undefined,
        options: { tmpDir: allowed, pid: 5151 },
        onHook: (event, handler) => {
          events.push(event);
          hooks.set(event, handler);
        },
        onExit: () => undefined,
        start: async ({ root, home }) => {
          events.push('start');
          startRoot = root;
          expect(existsSync(home)).toBe(true);
          throw startError;
        },
      }),
    ).rejects.toThrow('start failed');

    expect(events).toContain('SIGTERM');
    expect(events).toContain('SIGINT');
    expect(events.indexOf('exit')).toBeGreaterThanOrEqual(0);
    expect(events.indexOf('exit')).toBeLessThan(events.indexOf('start'));
    expect(startRoot).not.toBe('');
    expect(existsSync(startRoot)).toBe(false);

    const running = await runFixtureServer({
      configured: undefined,
      options: { tmpDir: allowed, pid: 6161 },
      onHook: (event, handler) => {
        hooks.set(event, handler);
      },
      onExit: () => undefined,
      start: async () => ({ close: async () => undefined }),
    });
    expect(existsSync(running.root)).toBe(true);
    hooks.get('exit')?.();
    expect(existsSync(running.root)).toBe(false);
  });

  it('accepts workspace roots via isSafeE2ERoot and removes them safely', () => {
    const { root: allowed } = createTempRoot();
    const workspaceRoot = path.join(allowed, `${E2E_WORKSPACE_PREFIX}123-abc`);
    mkdirSync(workspaceRoot);
    writeFileSync(path.join(workspaceRoot, 'note.txt'), 'keep');
    expect(isSafeE2ERoot(workspaceRoot, { tmpDir: allowed })).toBe(true);
    expect(isSafeE2EHomeRoot(workspaceRoot, { tmpDir: allowed })).toBe(false);
    expect(removeFixtureRoot(workspaceRoot, { tmpDir: allowed })).toBe(true);
    expect(existsSync(workspaceRoot)).toBe(false);
  });

  it('sweeps dead-pid and stale legacy roots while keeping live, fresh, configured and unrelated dirs', () => {
    const { root: allowed } = createTempRoot();
    const makeDir = (name: string): string => {
      const dir = path.join(allowed, name);
      mkdirSync(dir);
      writeFileSync(path.join(dir, 'marker.txt'), 'keep');
      return dir;
    };
    const aliveHome = makeDir(`${E2E_HOME_PREFIX}111-alive`);
    const deadHome = makeDir(`${E2E_HOME_PREFIX}222-dead`);
    const aliveWorkspace = makeDir(`${E2E_WORKSPACE_PREFIX}111-alive`);
    const deadWorkspace = makeDir(`${E2E_WORKSPACE_PREFIX}222-dead`);
    const legacyOldHome = makeDir(`${E2E_HOME_PREFIX}legacy-old`);
    const legacyFreshWorkspace = makeDir(`${E2E_WORKSPACE_PREFIX}legacy-fresh`);
    const configured = makeDir(`${E2E_HOME_PREFIX}333-configured`);
    const unrelated = makeDir('unrelated-dir');
    const now = Date.now();
    const staleDate = new Date(now - 2 * 60 * 60 * 1000);
    utimesSync(legacyOldHome, staleDate, staleDate);
    const freshDate = new Date(now - 10 * 1000);
    utimesSync(legacyFreshWorkspace, freshDate, freshDate);

    const logs: string[] = [];
    sweepFixtureRoots({
      tmpDir: allowed,
      configured,
      now,
      staleMs: 60 * 60 * 1000,
      isProcessAlive: (pid) => pid === 111,
      log: (text) => logs.push(text),
    });

    expect(existsSync(aliveHome)).toBe(true);
    expect(existsSync(aliveWorkspace)).toBe(true);
    expect(existsSync(configured)).toBe(true);
    expect(existsSync(legacyFreshWorkspace)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
    expect(existsSync(deadHome)).toBe(false);
    expect(existsSync(deadWorkspace)).toBe(false);
    expect(existsSync(legacyOldHome)).toBe(false);
    expect(logs).toEqual([]);
  });

  it('detects live process ids and rejects invalid pids', () => {
    expect(isProcessAlive(process.pid)).toBe(true);
    expect(isProcessAlive(0)).toBe(false);
    expect(isProcessAlive(-1)).toBe(false);
    expect(isProcessAlive(Number.NaN)).toBe(false);
  });
});
