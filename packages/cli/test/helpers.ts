import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll } from 'vitest';
import type { EnvVarWriterPort } from '@cra2/core';
import type { CliIo } from '../src/index.js';

export const TEST_MODEL_REF = 'Mock/test-model';

export class FakeCliIo implements CliIo {
  stdoutText = '';
  stderrText = '';
  env: Record<string, string | undefined>;
  cwd: string;
  isTTY: boolean;
  platform: NodeJS.Platform = 'win32';
  stdinText = '';
  browserUrls: string[] = [];
  prompts: Array<{ question: string; defaultYes: boolean; answer: boolean }> = [];
  readonly answers: Array<boolean | undefined> = [];
  onOpenBrowser?: (url: string) => void;

  constructor(options: { env?: Record<string, string | undefined>; cwd?: string; isTTY?: boolean } = {}) {
    this.env = options.env ?? {};
    this.cwd = options.cwd ?? process.cwd();
    this.isTTY = options.isTTY ?? false;
  }

  stdout(text: string): void {
    this.stdoutText += text;
  }

  stderr(text: string): void {
    this.stderrText += text;
  }

  readStdin(): Promise<string> {
    return Promise.resolve(this.stdinText);
  }

  async confirm(question: string, defaultYes: boolean): Promise<boolean> {
    const next = this.answers.length > 0 ? this.answers.shift() : undefined;
    const answer = next === undefined ? defaultYes : next;
    this.prompts.push({ question, defaultYes, answer });
    this.stdout(`${question} ${defaultYes ? '[Y/n]' : '[y/N]'} ${answer ? 'y' : 'n'}\n`);
    return answer;
  }

  openBrowser(url: string): void {
    this.browserUrls.push(url);
    this.onOpenBrowser?.(url);
  }
}

export class FakeEnvWriter implements EnvVarWriterPort {
  readonly sets: Array<{ name: string; value: string }> = [];
  readonly removed: string[] = [];
  readonly values = new Map<string, string>();
  failOnSet = false;
  failOnRemove = false;

  set(name: string, value: string): void {
    if (this.failOnSet) {
      throw new Error('fake env writer set failed');
    }
    this.sets.push({ name, value });
    this.values.set(name, value);
  }

  remove(name: string): void {
    if (this.failOnRemove) {
      throw new Error('fake env writer remove failed');
    }
    this.removed.push(name);
    this.values.delete(name);
  }
}

export interface CliTestContext {
  root: string;
  home: string;
  workspace: string;
  env: Record<string, string | undefined>;
}

const createdTempRoots = new Set<string>();

export function createTempRoot(prefix = 'cra2-m6-cli-'): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  createdTempRoots.add(root);
  return root;
}

/** Removes temp roots created by this test file with Windows-friendly retries. */
export function cleanupTempRoots(): void {
  for (const root of [...createdTempRoots]) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 20, retryDelay: 200 });
      createdTempRoots.delete(root);
    } catch (error) {
      process.stderr.write(
        `[test-cleanup] 未能清理临时目录 ${root}：${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
}

afterAll(() => {
  cleanupTempRoots();
});

export function createCliTestContext(prefix = 'cra2-m6-cli-'): CliTestContext {
  const root = createTempRoot(prefix);
  const home = path.join(root, 'home');
  const workspace = path.join(root, 'workspace');
  mkdirSync(home, { recursive: true });
  mkdirSync(workspace, { recursive: true });
  return {
    root,
    home,
    workspace,
    env: { CRA2_HOME: home, HOME: root, USERPROFILE: root },
  };
}

export function writeTestModels(
  home: string,
  options: { provider?: string; model?: string; apiKey?: string | null } = {},
): void {
  const provider = options.provider ?? 'Mock';
  const model = options.model ?? 'test-model';
  const providerEntry = {
    name: provider,
    base_url: 'http://127.0.0.1:1',
    models: [model],
    ...(options.apiKey === null ? {} : { api_key: options.apiKey ?? 'sk-test-cli-mock-key' }),
  };
  writeFileSync(
    path.join(home, 'models.json'),
    `${JSON.stringify({ default: `${provider}/${model}`, providers: [providerEntry] }, null, 2)}\n`,
    'utf8',
  );
}

export function writeWorkspaceFile(root: string, relative: string, content: string): string {
  const target = path.join(root, relative);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
  return target;
}
