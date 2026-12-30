import { existsSync, mkdirSync, mkdtempSync, utimesSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  isInsideDirectory,
  isTestTmpRootPath,
  removeStagingRoot,
  removeTempPath,
  resolveTestTmpRoot,
  sweepStaleRuns,
  TEST_TMP_ROOT,
} from './tmp-root.js';

const tmpDir = path.resolve(os.tmpdir());
const fallbackFor = (pid: number): string => path.join(tmpDir, `cra2-m2-tests-${String(pid)}`);

describe('core test staging root whitelist', () => {
  it('falls back to the default root for empty, blank or relative values', () => {
    expect(resolveTestTmpRoot(undefined, { tmpDir, pid: 123 })).toBe(fallbackFor(123));
    expect(resolveTestTmpRoot('', { tmpDir, pid: 123 })).toBe(fallbackFor(123));
    expect(resolveTestTmpRoot('   ', { tmpDir, pid: 123 })).toBe(fallbackFor(123));
    expect(resolveTestTmpRoot('cra2-m2-tests-123', { tmpDir, pid: 123 })).toBe(fallbackFor(123));
    expect(resolveTestTmpRoot('./cra2-m2-tests-123', { tmpDir, pid: 123 })).toBe(
      fallbackFor(123),
    );
  });

  it('accepts only staging roots directly under the temp directory', () => {
    const valid = path.join(tmpDir, 'cra2-m2-tests-42');
    expect(isTestTmpRootPath(valid)).toBe(true);
    expect(resolveTestTmpRoot(valid, { tmpDir, pid: 7 })).toBe(path.resolve(valid));

    const rejected = [
      path.join(tmpDir, '..', 'cra2-m2-tests-42'),
      path.join(tmpDir, 'nested', 'cra2-m2-tests-42'),
      path.join(tmpDir, 'not-a-staging-root'),
      path.join(tmpDir, 'cra2-m2-tests'),
      path.join(tmpDir, 'cra2-m2-tests-abc'),
      path.join(tmpDir, 'cra2-m2-tests-42-evil'),
      path.join(valid, 'child'),
      tmpDir,
      `${valid}\0`,
    ];
    for (const candidate of rejected) {
      expect(isTestTmpRootPath(candidate), candidate).toBe(false);
      expect(resolveTestTmpRoot(candidate, { tmpDir, pid: 7 }), candidate).toBe(fallbackFor(7));
    }
  });

  it('handles containment and basename casing per platform', () => {
    const upperName = path.join(tmpDir, 'CRA2-M2-TESTS-77');
    if (process.platform === 'win32') {
      expect(
        resolveTestTmpRoot(upperName, { tmpDir: tmpDir.toUpperCase(), pid: 1 }),
      ).toBe(path.resolve(upperName));
      expect(isInsideDirectory(tmpDir.toUpperCase(), path.join(tmpDir.toLowerCase(), 'x'))).toBe(
        true,
      );
    } else {
      expect(resolveTestTmpRoot(upperName, { tmpDir, pid: 1 })).toBe(fallbackFor(1));
    }
    expect(isInsideDirectory(tmpDir, tmpDir)).toBe(false);
    expect(isInsideDirectory(tmpDir, path.join(tmpDir, '..'))).toBe(false);
    expect(isInsideDirectory(tmpDir, 'relative')).toBe(false);
    expect(isInsideDirectory(tmpDir, path.join(tmpDir, 'child', 'nested'))).toBe(true);
  });

  it('exports a validated staging root', () => {
    expect(isTestTmpRootPath(TEST_TMP_ROOT)).toBe(true);
  });

  it('refuses to delete non-staging or outside directories', () => {
    const parent = mkdtempSync(path.join(tmpDir, 'cra2-tmp-root-guard-'));
    try {
      const allowed = path.join(parent, 'allowed');
      const outside = path.join(parent, 'outside');
      mkdirSync(allowed, { recursive: true });
      mkdirSync(outside, { recursive: true });

      const wrongName = path.join(allowed, 'cra2-m2-tests-keep');
      mkdirSync(wrongName);
      writeFileSync(path.join(wrongName, 'marker.txt'), 'keep');
      expect(removeStagingRoot(wrongName, { tmpDir: allowed })).toBe(false);
      expect(existsSync(path.join(wrongName, 'marker.txt'))).toBe(true);

      const escaped = path.join(outside, 'cra2-m2-tests-42');
      mkdirSync(escaped);
      writeFileSync(path.join(escaped, 'marker.txt'), 'keep');
      expect(removeStagingRoot(escaped, { tmpDir: allowed })).toBe(false);
      expect(existsSync(path.join(escaped, 'marker.txt'))).toBe(true);

      // removeTempPath itself refuses relative paths instead of resolving them.
      expect(removeTempPath('relative-path')).toBe(false);

      const staging = path.join(allowed, 'cra2-m2-tests-42');
      mkdirSync(staging);
      writeFileSync(path.join(staging, 'tmp.txt'), 'x');
      expect(removeStagingRoot(staging, { tmpDir: allowed })).toBe(true);
      expect(existsSync(staging)).toBe(false);
    } finally {
      removeTempPath(parent);
    }
  });

  it('sweeps dead-process staging roots while preserving live and current-run roots', () => {
    const parent = mkdtempSync(path.join(tmpDir, 'cra2-tmp-root-sweep-'));
    try {
      const dead = path.join(parent, 'cra2-m2-tests-501');
      const live = path.join(parent, 'cra2-m2-tests-502');
      const current = path.join(parent, 'cra2-m2-tests-503');
      const freshLegacy = path.join(parent, 'cra2-m2-tests');
      for (const dir of [dead, live, current, freshLegacy]) {
        mkdirSync(dir);
        writeFileSync(path.join(dir, 'marker.txt'), 'x');
      }
      utimesSync(freshLegacy, 1_999_999_999, 1_999_999_999);
      // The sweep only matches the exact legacy basename, so use a separate
      // base directory to exercise old-legacy cleanup safely.
      const legacyBase = path.join(parent, 'legacy');
      mkdirSync(legacyBase);
      const staleLegacy = path.join(legacyBase, 'cra2-m2-tests');
      mkdirSync(staleLegacy);
      const oldSeconds = 10_000;
      utimesSync(staleLegacy, oldSeconds, oldSeconds);

      sweepStaleRuns({
        tmpDir: parent,
        isProcessAlive: (pid) => pid === 502 || pid === 503,
        now: () => 2_000_000_000_000,
      });
      expect(existsSync(dead)).toBe(false);
      expect(existsSync(live)).toBe(true);
      expect(existsSync(current)).toBe(true);
      expect(existsSync(freshLegacy)).toBe(true);

      sweepStaleRuns({
        tmpDir: legacyBase,
        now: () => 10_000_000_000_000,
      });
      expect(existsSync(staleLegacy)).toBe(false);
    } finally {
      removeTempPath(parent);
    }
  });
});
