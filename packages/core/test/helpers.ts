import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createWorkspace, type Workspace } from '../src/workspace/workspace.js';

/**
 * Shared staging root for test temp dirs. Tests never delete their temp dirs;
 * the whole staging root is recycled once after the milestone verification.
 */
export const TEST_TMP_ROOT = path.join(os.tmpdir(), 'cra2-m2-tests');

export function makeTempDir(prefix = 'case'): string {
  mkdirSync(TEST_TMP_ROOT, { recursive: true });
  return mkdtempSync(path.join(TEST_TMP_ROOT, `${prefix}-`));
}

export interface TestWorkspace {
  root: string;
  dataDir: string;
  workspace: Workspace;
}

export function makeWorkspace(prefix = 'ws'): TestWorkspace {
  const base = makeTempDir(prefix);
  const root = path.join(base, 'workspace');
  const dataDir = path.join(base, 'data');
  mkdirSync(root, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  const workspace = createWorkspace({ root, dataDir, appHome: dataDir });
  return { root, dataDir, workspace };
}

export function writeText(root: string, relativePath: string, content: string | Buffer): string {
  const target = path.join(root, relativePath);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content);
  return target;
}
