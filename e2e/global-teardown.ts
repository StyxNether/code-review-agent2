import { readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { E2E_HOME_PREFIX, isSafeE2EHomeRoot, removeFixtureRoot } from './fixture-home.mjs';

const LEGACY_STALE_MS = 60 * 60 * 1000;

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

function samePath(left: string, right: string): boolean {
  const normalizedLeft = path.resolve(left);
  const normalizedRight = path.resolve(right);
  return process.platform === 'win32'
    ? normalizedLeft.toLowerCase() === normalizedRight.toLowerCase()
    : normalizedLeft === normalizedRight;
}

/**
 * Removes this Playwright run's fixture-server temp home after the project
 * webServer has been stopped (Windows force-kills it, so the fixture's own
 * SIGTERM/exit cleanup hooks never run). Configured paths are only honored
 * when they resolve to a cra2-e2e-home-* direct child of os.tmpdir(); orphaned
 * homes from dead processes are swept too, while homes owned by live
 * concurrent runs are left alone.
 */
export default function globalTeardown(): void {
  const configured = process.env.CRA2_E2E_HOME;
  if (configured !== undefined && isSafeE2EHomeRoot(configured)) {
    removeFixtureRoot(configured);
  }
  const base = tmpdir();
  let entries: string[];
  try {
    entries = readdirSync(base);
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.startsWith(E2E_HOME_PREFIX)) {
      continue;
    }
    const target = path.join(base, entry);
    if (configured !== undefined && samePath(target, configured)) {
      continue;
    }
    const match = /^cra2-e2e-home-(\d+)-/.exec(entry);
    if (match?.[1] !== undefined) {
      if (isProcessAlive(Number(match[1]))) {
        continue;
      }
    } else {
      // Legacy random-suffix dir: only sweep when old enough to be orphaned.
      try {
        if (Date.now() - statSync(target).mtimeMs < LEGACY_STALE_MS) {
          continue;
        }
      } catch {
        continue;
      }
    }
    removeFixtureRoot(target);
  }
}
