import { lstatSync, readdirSync, rmSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  isInsideDirectory,
  isTestTmpRootPath,
  resolveTestTmpRoot,
  type TestTmpRootOptions,
} from './tmp-root-path.js';

export { isInsideDirectory, isTestTmpRootPath, resolveTestTmpRoot, type TestTmpRootOptions };

/** Shared staging root for core test temp dirs (validated per Vitest run). */
export const TEST_TMP_ROOT = resolveTestTmpRoot(process.env.CRA2_CORE_TEST_TMP_ROOT);

/**
 * Removes a temp path with Windows-friendly retries. Paths outside the allowed
 * temp root (default os.tmpdir()) are refused so a bad caller can never delete
 * repository/user directories. Failures are logged instead of thrown so a
 * transient EPERM (e.g. a killed child process still releasing its cwd handle)
 * cannot fail a test file; the next run's global setup sweeps remaining roots.
 */
export function removeTempPath(target: string, baseDir: string = os.tmpdir()): boolean {
  if (!isInsideDirectory(baseDir, target)) {
    process.stderr.write(`[test-cleanup] 拒绝清理临时目录之外的路径：${target}\n`);
    return false;
  }
  try {
    rmSync(target.trim(), { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
    return true;
  } catch (error) {
    process.stderr.write(
      `[test-cleanup] 未能清理临时目录 ${target}：${error instanceof Error ? error.message : String(error)}\n`,
    );
    return false;
  }
}

/**
 * Removes a staging root only after re-validating its location/basename and
 * rejecting symlinks/junctions. Global teardown uses this defensive check even
 * though TEST_TMP_ROOT was already resolved through the same whitelist.
 */
export function removeStagingRoot(
  target: string,
  options: TestTmpRootOptions = {},
): boolean {
  if (!isTestTmpRootPath(target, options)) {
    process.stderr.write(`[test-cleanup] 拒绝清理非 staging 目录：${target}\n`);
    return false;
  }
  try {
    if (lstatSync(target).isSymbolicLink()) {
      process.stderr.write(`[test-cleanup] 拒绝清理符号链接：${target}\n`);
      return false;
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      process.stderr.write(
        `[test-cleanup] 无法检查 ${target}：${error instanceof Error ? error.message : String(error)}\n`,
      );
      return false;
    }
  }
  return removeTempPath(target, options.tmpDir ?? os.tmpdir());
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== 'ESRCH';
  }
}

export interface SweepStaleRunsOptions {
  /** Base directory to scan (defaults to os.tmpdir()). */
  tmpDir?: string;
  /** Liveness probe override for deterministic tests. */
  isProcessAlive?: (pid: number) => boolean;
  /** Clock override for legacy-root age checks in tests. */
  now?: () => number;
}

/**
 * Removes staging roots left by dead Vitest processes (crash/kill) without
 * touching roots owned by other concurrently running test processes.
 */
export function sweepStaleRuns(options: SweepStaleRunsOptions = {}): void {
  const base = path.resolve(options.tmpDir ?? os.tmpdir());
  const alive = options.isProcessAlive ?? isProcessAlive;
  const now = options.now?.() ?? Date.now();
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    return;
  }
  for (const entry of entries) {
    const target = path.join(base, entry);
    if (entry === 'cra2-m2-tests') {
      // Legacy fixed staging root from older runs; remove once stale.
      try {
        if (now - statSync(target).mtimeMs > 60 * 60 * 1000) {
          removeTempPath(target, base);
        }
      } catch {
        // Missing/unreadable legacy root is fine.
      }
      continue;
    }
    const match = /^cra2-m2-tests-(\d+)$/.exec(entry);
    if (match?.[1] === undefined) {
      continue;
    }
    const pid = Number(match[1]);
    if (alive(pid)) {
      continue;
    }
    removeStagingRoot(target, { tmpDir: base });
  }
}
