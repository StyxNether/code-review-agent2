import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runCli } from '../src/index.js';
import { runEvalCase } from '../src/eval/cases.js';
import { parseEvalCase, type EvalReport } from '../src/eval/types.js';
import { defaultEvalCasesDir } from '../src/paths.js';
import { FakeCliIo } from './helpers.js';

const FIXED_CLOCK = (): Date => new Date('2026-01-02T03:04:05.000Z');
const createdDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'cra2-m6-eval-'));
  createdDirs.push(dir);
  return dir;
}

function loadFixture(name: string): Record<string, unknown> {
  return JSON.parse(readFileSync(path.join(defaultEvalCasesDir(), `${name}.json`), 'utf8')) as Record<
    string,
    unknown
  >;
}

afterEach(() => {
  vi.unstubAllGlobals();
  for (const dir of createdDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('cra2 eval', () => {
  it('runs all repository fixtures offline without user config or network', async () => {
    const fetchSpy = vi.fn(() => {
      throw new Error('unexpected network request during eval');
    });
    vi.stubGlobal('fetch', fetchSpy);
    const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
    const code = await runCli(['eval', '--json'], io, { clock: FIXED_CLOCK });
    expect(code).toBe(0);
    expect(fetchSpy).not.toHaveBeenCalled();
    const report = JSON.parse(io.stdoutText) as EvalReport;
    expect(report.version).toBe(1);
    expect(report.generatedAt).toBe('2026-01-02T03:04:05.000Z');
    expect(report.total).toBe(9);
    expect(report.passed).toBe(9);
    expect(report.failed).toBe(0);
    expect(report.cases.every((item) => item.status === 'pass')).toBe(true);
    expect(report.cases.every((item) => item.checks.length > 0)).toBe(true);
    expect(report.cases.every((item) => item.error === undefined)).toBe(true);

    const stdinCase = report.cases.find((item) => item.id === 'review-stdin-clean');
    expect(stdinCase).toBeDefined();
    expect('cachedTokens' in (stdinCase?.usage ?? {})).toBe(false);
    expect(report.totals.cachedTokens).toBeGreaterThan(0);
    expect(report.totals.cachedUnknownCases).toBe(1);
    const cachedKnownCases = report.cases.filter((item) => item.usage.cachedTokens !== undefined);
    expect(cachedKnownCases.length).toBeGreaterThan(0);
    expect(report.cases.some((item) => item.usage.cachedTokens === undefined)).toBe(true);
    for (const item of cachedKnownCases) {
      expect(item.usage.cachedInputTokens).toBe(item.usage.inputTokens);
    }
    const expectedCachedTokens = cachedKnownCases.reduce(
      (sum, item) => sum + (item.usage.cachedTokens ?? 0),
      0,
    );
    const expectedCachedInputTokens = cachedKnownCases.reduce(
      (sum, item) => sum + (item.usage.cachedInputTokens ?? 0),
      0,
    );
    expect(report.totals.cachedTokens).toBe(expectedCachedTokens);
    expect(report.totals.cachedInputTokens).toBe(expectedCachedInputTokens);
    expect(report.totals.inputTokens).toBeGreaterThan(expectedCachedInputTokens);
    expect(report.totals.cacheHitRate).toBeCloseTo(expectedCachedTokens / expectedCachedInputTokens);
    expect(report.totals.cacheHitRate).toBeGreaterThan(
      expectedCachedTokens / report.totals.inputTokens,
    );

    const denyCase = report.cases.find((item) => item.id === 'agent-approval-deny');
    expect(denyCase?.trace.approvalDenied).toBe(1);
    expect(denyCase?.trace.approvalRequested).toBe(1);
    expect(denyCase?.trace.toolNames).toEqual(['write_file']);

    const maxRounds = report.cases.find((item) => item.id === 'agent-max-rounds');
    expect(maxRounds?.trace.finishReason).toBe('max_rounds');
    expect(
      maxRounds?.checks.some((check) => check.name === 'trace.prefixChangeReason' && check.passed),
    ).toBe(true);
    expect(
      maxRounds?.checks.some((check) => check.name === 'trace.finalizeToolLess' && check.passed),
    ).toBe(true);

    const retry = report.cases.find((item) => item.id === 'review-schema-retry');
    expect(retry?.trace.modelCalls).toBe(2);
    expect(retry?.checks.some((item) => item.name === 'review.exitCode' && item.passed)).toBe(true);
    expect(
      retry?.checks.some((item) => item.name === 'trace.callContains[2]' && item.passed),
    ).toBe(true);

    const perFile = report.cases.find((item) => item.id === 'review-per-file');
    expect(
      perFile?.checks.some((item) => item.name === 'trace.minDistinctSessions' && item.passed),
    ).toBe(true);
    expect(
      perFile?.checks.some((item) => item.name === 'review.singleResultRendering' && item.passed),
    ).toBe(true);
  }, 30_000);

  it('documents review-only allowExec and agent permission controls in --help', async () => {
    const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
    const code = await runCli(['eval', '--help'], io, { clock: FIXED_CLOCK });
    expect(code).toBe(0);
    expect(io.stdoutText).toContain('review 用例可通过 request.allowExec');
    expect(io.stdoutText).toContain('agent 用例使用完整工具集（不读取 allowExec）');
    expect(io.stdoutText).not.toContain('声明 allowExec 的 agent 用例');
  });

  it('renders a Markdown report and filters with --fixture', async () => {
    const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
    const code = await runCli(['eval', '--fixture', 'review-inline-critical'], io, {
      clock: FIXED_CLOCK,
    });
    expect(code).toBe(0);
    expect(io.stdoutText).toContain('# cra2 eval 报告');
    expect(io.stdoutText).toContain('review-inline-critical');
    expect(io.stdoutText).not.toContain('agent-edit-file');
    expect(io.stdoutText).toContain('[x] review.exitCode');
    expect(io.stdoutText).toContain('缓存');
  }, 15_000);

  it('writes report with --out and leaves stdout empty', async () => {
    const root = makeTempDir();
    const out = path.join(root, 'reports', 'eval.md');
    const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
    const code = await runCli(
      ['eval', '--fixture', 'review-stdin-clean', '-o', out],
      io,
      { clock: FIXED_CLOCK },
    );
    expect(code).toBe(0);
    expect(io.stdoutText).toBe('');
    const content = readFileSync(out, 'utf8');
    expect(content).toContain('review-stdin-clean');
    expect(content).toContain('未知');
  }, 15_000);

  it('returns exit 1 when an assertion fails and reports the failed check', async () => {
    const root = makeTempDir();
    const fixture = loadFixture('review-inline-critical') as {
      id: string;
      expect: { exitCode: number };
    };
    fixture.id = 'intentional-failure';
    fixture.expect.exitCode = 0;
    writeFileSync(path.join(root, 'failing.json'), JSON.stringify(fixture), 'utf8');
    const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
    const code = await runCli(['eval', '--cases-dir', root, '--json'], io, { clock: FIXED_CLOCK });
    expect(code).toBe(1);
    const report = JSON.parse(io.stdoutText) as EvalReport;
    expect(report.failed).toBe(1);
    expect(report.cases[0]?.status).toBe('fail');
    const failedCheck = report.cases[0]?.checks.find((check) => !check.passed);
    expect(failedCheck?.name).toBe('review.exitCode');
    expect(failedCheck?.detail).toContain('期望 0');
  }, 15_000);

  it('rejects malformed nested fixture fields, bad regexes, escaping paths and duplicate ids with exit 2', async () => {
    const runSingle = async (mutate: (fixture: Record<string, unknown>) => void, source = 'review-inline-critical'): Promise<FakeCliIo> => {
      const root = makeTempDir();
      const fixture = loadFixture(source);
      mutate(fixture);
      writeFileSync(path.join(root, 'case.json'), JSON.stringify(fixture), 'utf8');
      const io = new FakeCliIo({ env: {}, cwd: process.cwd() });
      expect(await runCli(['eval', '--cases-dir', root], io)).toBe(2);
      return io;
    };
    const unknownKey = await runSingle((fixture) => {
      const expect = fixture.expect as { review: Record<string, unknown> };
      expect.review.unknownField = true;
    });
    expect(unknownKey.stderrText).toContain('未知字段');

    const badFilesShape = await runSingle((fixture) => {
      const expect = fixture.expect as { review: Record<string, unknown> };
      expect.review.files = 'not-an-array';
    });
    expect(badFilesShape.stderrText).toContain('必须是数组');

    const badRegex = await runSingle((fixture) => {
      const expect = fixture.expect as { review: Record<string, unknown> };
      expect.review.summaryMatches = '[unclosed';
    });
    expect(badRegex.stderrText).toContain('正则');

    const badPath = await runSingle((fixture) => {
      fixture.input = { paths: ['../outside'] };
    }, 'review-per-file');
    expect(badPath.stderrText).toContain('..');

    const badAsk = await runSingle((fixture) => {
      fixture.request = {
        task: '写入',
        permissionMode: 'ask',
        headless: false,
        approvalPolicy: 'none',
      };
    }, 'agent-edit-file');
    expect(badAsk.stderrText).toContain('approvalPolicy');

    const agentAllowExec = await runSingle((fixture) => {
      fixture.request = { task: '写入', allowExec: true };
    }, 'agent-edit-file');
    expect(agentAllowExec.stderrText).toContain('未知字段');
    expect(agentAllowExec.stderrText).toContain('allowExec');

    const dupRoot = makeTempDir();
    const dup = loadFixture('review-stdin-clean');
    writeFileSync(path.join(dupRoot, 'a.json'), JSON.stringify(dup), 'utf8');
    writeFileSync(path.join(dupRoot, 'b.json'), JSON.stringify(dup), 'utf8');
    const dupIo = new FakeCliIo({ env: {}, cwd: process.cwd() });
    expect(await runCli(['eval', '--cases-dir', dupRoot], dupIo)).toBe(2);
    expect(dupIo.stderrText).toContain('id 重复');
  }, 20_000);

  it('rejects invalid JSON, schema violations and unknown --fixture with exit 2', async () => {
    const root = makeTempDir();
    mkdirSync(root, { recursive: true });
    writeFileSync(path.join(root, 'broken.json'), '{ not json', 'utf8');
    const broken = new FakeCliIo({ env: {}, cwd: process.cwd() });
    expect(await runCli(['eval', '--cases-dir', root], broken)).toBe(2);
    expect(broken.stderrText).toContain('无法读取评测用例');

    const invalid = new FakeCliIo({ env: {}, cwd: process.cwd() });
    writeFileSync(path.join(root, 'broken.json'), JSON.stringify({ title: 'missing id' }), 'utf8');
    expect(await runCli(['eval', '--cases-dir', root], invalid)).toBe(2);
    expect(invalid.stderrText).toContain('无效');

    const missing = new FakeCliIo({ env: {}, cwd: process.cwd() });
    expect(await runCli(['eval', '--fixture', 'no-such-case'], missing)).toBe(2);
    expect(missing.stderrText).toContain('未找到评测用例');
  }, 15_000);

  it('aborts a hanging fixture at the per-case timeout', async () => {
    const fixture = loadFixture('review-stdin-clean') as {
      script: Array<Record<string, unknown>>;
    };
    fixture.script[0] = { ...fixture.script[0], delayMs: 1000 };
    const definition = parseEvalCase(fixture, 'slow.json');
    const report = await runEvalCase(definition, { timeoutMs: 60 });
    expect(report.status).toBe('fail');
    expect(report.error).toContain('超时');
  }, 15_000);
});
