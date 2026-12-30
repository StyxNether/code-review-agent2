import os from 'node:os';
import path from 'node:path';

const TEST_TMP_ROOT_BASENAME = /^cra2-m2-tests-\d+$/;

export interface TestTmpRootOptions {
  /** Base temp directory; defaults to os.tmpdir(). */
  tmpDir?: string;
  /** Process id used for the default staging root name. */
  pid?: number;
  /** Platform used for case-insensitive containment on Windows. */
  platform?: NodeJS.Platform;
}

function normalizeForPlatform(value: string, platform: NodeJS.Platform): string {
  return platform === 'win32' ? value.toLowerCase() : value;
}

/**
 * Returns the relative path from parent to target when target is a strict
 * descendant of parent, or undefined when it escapes/is equal/relative input
 * is invalid. Containment is case-insensitive on Windows.
 */
function relativeWithin(
  parent: string,
  target: string,
  platform: NodeJS.Platform,
): string | undefined {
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
 * Pure containment check: true when target is an absolute path strictly inside
 * parent (case-insensitive on Windows; relative paths and traversal rejected).
 */
export function isInsideDirectory(
  parent: string,
  target: string,
  options: Pick<TestTmpRootOptions, 'platform'> = {},
): boolean {
  if (typeof target !== 'string') {
    return false;
  }
  const trimmed = target.trim();
  if (trimmed === '' || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  return relativeWithin(parent, trimmed, platform) !== undefined;
}

/**
 * Pure staging-root validation: candidate must be an absolute direct child of
 * tmpDir whose basename matches `cra2-m2-tests-<pid>`. Empty values, relative
 * paths, traversal, nested paths and non-staging names are rejected.
 */
export function isTestTmpRootPath(
  candidate: string | undefined,
  options: TestTmpRootOptions = {},
): boolean {
  if (typeof candidate !== 'string') {
    return false;
  }
  const trimmed = candidate.trim();
  if (trimmed === '' || trimmed.includes('\0') || !path.isAbsolute(trimmed)) {
    return false;
  }
  const platform = options.platform ?? process.platform;
  const tmpDir = path.resolve(options.tmpDir ?? os.tmpdir());
  const resolved = path.resolve(trimmed);
  const relative = relativeWithin(tmpDir, resolved, platform);
  if (relative === undefined || relative.includes(path.sep)) {
    return false;
  }
  return TEST_TMP_ROOT_BASENAME.test(normalizeForPlatform(path.basename(resolved), platform));
}

/**
 * Resolves CRA2_CORE_TEST_TMP_ROOT to a validated staging root, or falls back
 * to `cra2-m2-tests-<pid>` under tmpDir when the value is empty or unsafe.
 */
export function resolveTestTmpRoot(
  configured: string | undefined,
  options: TestTmpRootOptions = {},
): string {
  const tmpDir = path.resolve(options.tmpDir ?? os.tmpdir());
  const pid = options.pid ?? process.pid;
  const fallback = path.join(tmpDir, `cra2-m2-tests-${String(pid)}`);
  if (
    !isTestTmpRootPath(configured, {
      tmpDir,
      ...(options.platform !== undefined ? { platform: options.platform } : {}),
    })
  ) {
    return fallback;
  }
  return path.resolve((configured ?? '').trim());
}
