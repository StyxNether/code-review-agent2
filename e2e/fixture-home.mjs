import { lstatSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const E2E_HOME_PREFIX = 'cra2-e2e-home-';

function writeStderr(text) {
  process.stderr.write(text);
}

function normalizeForPlatform(value, platform) {
  return platform === 'win32' ? value.toLowerCase() : value;
}

function relativeWithin(parent, target, platform) {
  const parentResolved = path.resolve(parent);
  const targetResolved = path.resolve(target);
  const relative = path.relative(
    normalizeForPlatform(parentResolved, platform),
    normalizeForPlatform(targetResolved, platform),
  );
  if (
    relative === '' ||
    relative === '..' ||
    relative.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relative)
  ) {
    return undefined;
  }
  return relative;
}

/**
 * Pure validation for fixture home roots: absolute path, direct child of
 * tmpDir, basename prefixed with cra2-e2e-home-. Windows comparisons are
 * case-insensitive. Relative paths, empty values, null bytes and traversal
 * are rejected.
 * @param {unknown} candidate
 * @param {{ tmpDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {boolean}
 */
export function isSafeE2EHomeRoot(candidate, options = {}) {
  if (typeof candidate !== 'string') {
    return false;
  }
  const trimmed = candidate.trim();
  if (trimmed === '' || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const tmpDir = options.tmpDir ?? tmpdir();
  const relative = relativeWithin(tmpDir, trimmed, platform);
  if (relative === undefined || relative.includes(path.sep)) {
    return false;
  }
  return normalizeForPlatform(path.basename(path.resolve(trimmed)), platform).startsWith(
    E2E_HOME_PREFIX,
  );
}

function inspectExistingRoot(root, log) {
  try {
    const stats = lstatSync(root);
    if (stats.isSymbolicLink() || !stats.isDirectory()) {
      log(`[e2e] 忽略不安全的 CRA2_E2E_HOME（不是普通目录）：${root}\n`);
      return false;
    }
    return true;
  } catch (error) {
    if (error?.code === 'ENOENT') {
      return true;
    }
    log(
      `[e2e] 无法检查 CRA2_E2E_HOME ${root}：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/**
 * Removes a fixture root only after re-validating that it is a safe staging
 * directory directly under tmpDir (and not a symlink). Failures are logged to
 * stderr instead of swallowed; the boolean reports whether cleanup succeeded.
 * @param {string} root
 * @param {{ tmpDir?: string, platform?: NodeJS.Platform, log?: (text: string) => void }} [options]
 * @returns {boolean}
 */
export function removeFixtureRoot(root, options = {}) {
  const log = options.log ?? writeStderr;
  if (!isSafeE2EHomeRoot(root, options)) {
    log(`[e2e cleanup] 拒绝清理非 fixture 临时目录：${String(root)}\n`);
    return false;
  }
  try {
    if (lstatSync(root).isSymbolicLink()) {
      log(`[e2e cleanup] 拒绝清理符号链接：${root}\n`);
      return false;
    }
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      log(
        `[e2e cleanup] 无法检查 ${root}：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return false;
    }
  }
  try {
    rmSync(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    return true;
  } catch (error) {
    log(
      `[e2e cleanup] 未能清理 ${root}：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/**
 * Resolves and prepares the fixture home root. CRA2_E2E_HOME is honored only
 * when it is a safe staging directory under tmpDir (and not a symlink or
 * non-directory); otherwise the value is ignored and a fresh
 * cra2-e2e-home-<pid>-XXXXXX directory is created via mkdtempSync.
 * @param {string | undefined} configured
 * @param {{ tmpDir?: string, pid?: number, platform?: NodeJS.Platform, log?: (text: string) => void }} [options]
 * @returns {{ root: string, home: string, source: 'env' | 'created' }}
 */
export function prepareFixtureRoot(configured, options = {}) {
  const tmpDir = path.resolve(options.tmpDir ?? tmpdir());
  const platform = options.platform ?? process.platform;
  const log = options.log ?? writeStderr;
  const validationOptions = { tmpDir, platform };
  const trimmed = typeof configured === 'string' ? configured.trim() : '';
  let root;
  let source;

  if (trimmed !== '') {
    const safe = isSafeE2EHomeRoot(trimmed, validationOptions);
    if (!safe) {
      log(`[e2e] 忽略不安全的 CRA2_E2E_HOME：${configured}\n`);
    } else {
      const resolved = path.resolve(trimmed);
      if (inspectExistingRoot(resolved, log)) {
        if (removeFixtureRoot(resolved, { ...validationOptions, log })) {
          mkdirSync(resolved, { recursive: true });
          root = resolved;
          source = 'env';
        } else {
          log(`[e2e] 忽略无法清理的 CRA2_E2E_HOME：${configured}\n`);
        }
      }
    }
  }

  if (root === undefined) {
    const pid = options.pid ?? process.pid;
    root = mkdtempSync(path.join(tmpDir, `${E2E_HOME_PREFIX}${String(pid)}-`));
    source = 'created';
  }

  const home = path.join(root, 'home');
  try {
    mkdirSync(home, { recursive: true });
  } catch (error) {
    removeFixtureRoot(root, { ...validationOptions, log });
    throw error;
  }
  return { root, home, source };
}

/**
 * Creates the fixture home, registers exit/signal cleanup hooks BEFORE calling
 * start so a failed startup still removes the temp root, then returns the
 * started server together with cleanup/shutdown helpers.
 * @template T
 * @param {{
 *   configured?: string | undefined,
 *   start: (paths: { root: string, home: string }) => Promise<T>,
 *   options?: { tmpDir?: string, pid?: number, platform?: NodeJS.Platform, log?: (text: string) => void },
 *   onHook?: (event: 'exit' | 'SIGTERM' | 'SIGINT', handler: () => void) => void,
 *   onExit?: (code: number) => void,
 * }} input
 * @returns {Promise<{ root: string, home: string, source: 'env' | 'created', server: T, cleanup: () => void, shutdown: () => Promise<void> }>}
 */
export async function runFixtureServer({ configured, start, options = {}, onHook, onExit }) {
  const register =
    onHook ??
    ((event, handler) => {
      process.on(event, handler);
    });
  const exit =
    onExit ??
    ((code) => {
      process.exit(code);
    });
  const fixture = prepareFixtureRoot(configured, options);
  let server;
  let shuttingDown = false;
  const cleanup = () => {
    removeFixtureRoot(fixture.root, options);
  };
  const shutdown = async () => {
    if (shuttingDown) {
      return;
    }
    shuttingDown = true;
    try {
      await server?.close();
    } catch {
      // Ignore close errors during shutdown.
    }
    cleanup();
    exit(0);
  };

  register('exit', cleanup);
  register('SIGTERM', () => {
    void shutdown();
  });
  register('SIGINT', () => {
    void shutdown();
  });

  try {
    server = await start({ root: fixture.root, home: fixture.home });
  } catch (error) {
    cleanup();
    throw error;
  }
  return {
    root: fixture.root,
    home: fixture.home,
    source: fixture.source,
    server,
    cleanup,
    shutdown,
  };
}
