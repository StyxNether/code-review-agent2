import { lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const E2E_HOME_PREFIX = 'cra2-e2e-home-';
export const E2E_WORKSPACE_PREFIX = 'cra2-e2e-ws-';
const E2E_ROOT_PREFIXES = [E2E_HOME_PREFIX, E2E_WORKSPACE_PREFIX];
const LEGACY_STALE_MS = 60 * 60 * 1000;

function writeStderr(text) {
  process.stderr.write(text);
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function samePath(left, right, platform) {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return normalizeForPlatform(normalizedLeft, platform) === normalizeForPlatform(normalizedRight, platform);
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
 * Pure validation for e2e temp roots: absolute path, direct child of tmpDir,
 * basename prefixed with one of `prefixes` (default: fixture home and
 * workspace roots). Windows comparisons are case-insensitive. Relative paths,
 * empty values, null bytes and traversal are rejected.
 * @param {unknown} candidate
 * @param {{ tmpDir?: string, platform?: NodeJS.Platform, prefixes?: readonly string[] }} [options]
 * @returns {boolean}
 */
export function isSafeE2ERoot(candidate, options = {}) {
  if (typeof candidate !== 'string') {
    return false;
  }
  const trimmed = candidate.trim();
  if (trimmed === '' || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const tmpDir = options.tmpDir ?? tmpdir();
  const prefixes = options.prefixes ?? E2E_ROOT_PREFIXES;
  const relative = relativeWithin(tmpDir, trimmed, platform);
  if (relative === undefined || relative.includes(path.sep)) {
    return false;
  }
  const basename = normalizeForPlatform(path.basename(path.resolve(trimmed)), platform);
  return prefixes.some((prefix) => basename.startsWith(normalizeForPlatform(prefix, platform)));
}

/**
 * Home-only variant of {@link isSafeE2ERoot} (basename prefixed with
 * cra2-e2e-home-).
 * @param {unknown} candidate
 * @param {{ tmpDir?: string, platform?: NodeJS.Platform }} [options]
 * @returns {boolean}
 */
export function isSafeE2EHomeRoot(candidate, options = {}) {
  return isSafeE2ERoot(candidate, { ...options, prefixes: [E2E_HOME_PREFIX] });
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
  if (!isSafeE2ERoot(root, options)) {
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
 * True when a process with `pid` exists. Used to avoid sweeping temp roots
 * owned by live concurrent/previous runs.
 * @param {number} pid
 * @returns {boolean}
 */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error?.code !== 'ESRCH';
  }
}

/**
 * Sweeps orphaned e2e temp roots (fixture homes and workspace dirs) directly
 * under tmpDir. Roots named with an embedded PID are removed only when that
 * process is dead; legacy random-suffix roots only once older than staleMs;
 * the configured path is skipped. Shared by the fixture server startup sweep
 * and Playwright globalTeardown.
 * @param {{
 *   tmpDir?: string,
 *   platform?: NodeJS.Platform,
 *   log?: (text: string) => void,
 *   prefixes?: readonly string[],
 *   configured?: string | undefined,
 *   isProcessAlive?: (pid: number) => boolean,
 *   now?: number,
 *   staleMs?: number,
 * }} [options]
 * @returns {void}
 */
export function sweepFixtureRoots(options = {}) {
  const tmpDir = path.resolve(options.tmpDir ?? tmpdir());
  const platform = options.platform ?? process.platform;
  const log = options.log ?? writeStderr;
  const prefixes = options.prefixes ?? E2E_ROOT_PREFIXES;
  const alive = options.isProcessAlive ?? isProcessAlive;
  const now = options.now ?? Date.now();
  const staleMs = options.staleMs ?? LEGACY_STALE_MS;
  const configured =
    typeof options.configured === 'string' && options.configured.trim() !== ''
      ? path.resolve(options.configured.trim())
      : undefined;
  const pidPatterns = prefixes.map(
    (prefix) => [prefix, new RegExp(`^${escapeRegExp(prefix)}(\\d+)-`)],
  );
  let entries;
  try {
    entries = readdirSync(tmpDir);
  } catch {
    return;
  }
  for (const entry of entries) {
    const matched = pidPatterns.find(([prefix]) => entry.startsWith(prefix));
    if (matched === undefined) {
      continue;
    }
    const target = path.join(tmpDir, entry);
    if (configured !== undefined && samePath(target, configured, platform)) {
      continue;
    }
    const match = matched[1].exec(entry);
    if (match?.[1] !== undefined) {
      if (alive(Number(match[1]))) {
        continue;
      }
    } else {
      // Legacy random-suffix dir: only sweep when old enough to be orphaned.
      try {
        if (now - statSync(target).mtimeMs < staleMs) {
          continue;
        }
      } catch {
        continue;
      }
    }
    removeFixtureRoot(target, { tmpDir, platform, log, prefixes });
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
