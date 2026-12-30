import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  classifyReviewReadFailure,
  createContextManager,
  createMemoryService,
  createPermissionEngine,
  createReviewRunner,
  createSessionAgent,
  createSessionService,
  createStorage,
  INLINE_REVIEW_MAX_CONTENT_BYTES,
  LLMError,
  normalizeReviewResult,
  parseReviewResult,
  renderReviewJson,
  renderReviewMarkdown,
  ReviewError,
  StorageError,
  type ReviewRunner,
} from '../src/index.js';
import { makeWorkspace, ScriptedChatModel, writeText } from './helpers.js';

function reviewJson(input: {
  file: string;
  findings?: Array<{
    severity: '严重' | '一般' | '建议';
    location?: string;
    issue?: string;
    suggestion?: string;
    uncertain?: boolean;
  }>;
  summary?: string;
  topSummary?: string;
}): string {
  return JSON.stringify({
    files: [
      {
        file: input.file,
        findings: (input.findings ?? []).map((finding) => ({
          severity: finding.severity,
          location: finding.location ?? `${input.file}:1`,
          issue: finding.issue ?? '问题',
          suggestion: finding.suggestion ?? '建议',
          uncertain: finding.uncertain ?? false,
        })),
        summary: input.summary ?? '文件摘要',
      },
    ],
    summary: input.topSummary ?? '整体摘要',
  });
}

function setupReview(
  prefix: string,
  responses: ConstructorParameters<typeof ScriptedChatModel>[0],
  options: {
    env?: NodeJS.ProcessEnv;
    rules?: NonNullable<Parameters<typeof createReviewRunner>[0]['rules']>;
  } = {},
): {
  base: ReturnType<typeof makeWorkspace>;
  storage: ReturnType<typeof createStorage>;
  context: ReturnType<typeof createContextManager>;
  model: ScriptedChatModel;
  runner: ReviewRunner;
  reportDir: string;
} {
  const base = makeWorkspace(prefix);
  const storage = createStorage({ dataDir: base.dataDir });
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    maxContextTokens: 100_000,
  });
  const model = new ScriptedChatModel(responses);
  const reportDir = path.join(base.dataDir, 'reports');
  const runner = createReviewRunner({
    storage,
    context,
    llm: model,
    reportDir,
    projectId: 'proj-review',
    ...(options.env !== undefined ? { env: options.env } : {}),
    ...(options.rules !== undefined ? { rules: options.rules } : {}),
  });
  return { base, storage, context, model, runner, reportDir };
}

function lastUserMessage(model: ScriptedChatModel, callIndex: number): string {
  const messages = model.calls[callIndex]?.messages ?? [];
  return messages
    .filter((message) => message.role === 'user')
    .map((message) => message.content)
    .join('\n---\n');
}

async function captureError(fn: () => Promise<unknown>): Promise<unknown> {
  try {
    await fn();
  } catch (error) {
    return error;
  }
  throw new Error('预期抛出错误但成功返回');
}

describe('review output contract', () => {
  it('parses fenced JSON, rejects invalid contracts, and renders md/json from one result', () => {
    const valid = parseReviewResult('```json\n' + reviewJson({ file: 'a.py' }) + '\n```');
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.result.files[0]?.file).toBe('a.py');
      expect(renderReviewJson(valid.result)).toContain('"files"');
      expect(renderReviewMarkdown(valid.result)).toContain('## `a.py`');
    }
    const invalid = parseReviewResult(
      JSON.stringify({ files: [{ file: 'a.py', findings: [{ severity: 'critical', location: '', issue: '', suggestion: '' }], summary: '' }], summary: 'x' }),
    );
    expect(invalid.ok).toBe(false);
    if (!invalid.ok) {
      expect(invalid.issues.length).toBeGreaterThan(0);
    }
    expect(parseReviewResult('no json here').ok).toBe(false);
    const emptyFiles = parseReviewResult(JSON.stringify({ files: [], summary: '整体摘要' }));
    expect(emptyFiles.ok).toBe(false);
    if (!emptyFiles.ok) {
      expect(emptyFiles.issues.join('；')).toContain('files');
    }
    const blankSummary = parseReviewResult(
      JSON.stringify({
        files: [{ file: 'a.py', findings: [], summary: '' }],
        summary: '   ',
      }),
    );
    expect(blankSummary.ok).toBe(false);
    if (!blankSummary.ok) {
      expect(blankSummary.issues.join('；')).toContain('summary');
    }
  });

  it('normalizes Windows/absolute paths and locations to POSIX relative form', () => {
    const root = path.resolve('/tmp/review-root');
    const normalized = normalizeReviewResult(
      {
        files: [
          {
            file: `${root}\\src\\a.py`,
            findings: [
              {
                severity: '一般',
                location: `${root}\\src\\a.py:12`,
                issue: 'x',
                suggestion: '',
                uncertain: false,
              },
            ],
            summary: '',
          },
        ],
        summary: '整体摘要',
      },
      { root },
    );
    expect(normalized.files[0]?.file).toBe('src/a.py');
    expect(normalized.files[0]?.findings[0]?.location).toBe('src/a.py:12');
  });

  it('marks outside-root/traversal paths safely and revalidates the normalized result', () => {
    const root = path.resolve('/tmp/review-root');
    const normalized = normalizeReviewResult(
      {
        files: [
          {
            file: '../secret.py',
            findings: [
              { severity: '严重', location: '../secret.py:1-2', issue: 'x', suggestion: '', uncertain: false },
            ],
            summary: '',
          },
          {
            file: '/etc/passwd',
            findings: [{ severity: '一般', location: '/etc/passwd:3', issue: 'y', suggestion: '', uncertain: false }],
            summary: '',
          },
          {
            file: 'src/../src/a.py',
            findings: [{ severity: '建议', location: '42', issue: 'z', suggestion: '', uncertain: false }],
            summary: '',
          },
        ],
        summary: '整体摘要',
      },
      { root },
    );
    expect(normalized.files[0]?.file).toBe('<outside>');
    expect(normalized.files[0]?.findings[0]?.location).toBe('<outside>:1-2');
    expect(normalized.files[1]?.file).toBe('<outside>');
    expect(normalized.files[1]?.findings[0]?.location).toBe('<outside>:3');
    expect(normalized.files[2]?.file).toBe('src/a.py');
    expect(normalized.files[2]?.findings[0]?.location).toBe('src/a.py:42');
  });
});

describe('review runner', () => {
  it('reviews a single inline file, embeds numbered content and persists reviews/report', async () => {
    const env = setupReview('review-inline', [
      {
        content: reviewJson({
          file: 'syntax_error.py',
          findings: [
            { severity: '严重', location: 'syntax_error.py:2', issue: '缺少冒号', suggestion: '补全语法' },
            { severity: '建议', location: 'syntax_error.py:1', issue: '命名建议', uncertain: true },
          ],
        }),
        usage: { inputTokens: 40, outputTokens: 20, cachedTokens: 10 },
      },
    ]);
    try {
      const file = writeText(env.base.root, 'syntax_error.py', 'def broken()\n    pass\n');
      const result = await env.runner.run({ paths: [file], cwd: env.base.root, format: 'json' });
      expect(result.kind).toBe('inline');
      expect(result.target).toMatchObject({ kind: 'inline', files: ['syntax_error.py'] });
      expect(result.result.files[0]?.file).toBe('syntax_error.py');
      expect(result.exitCode).toBe(1); // json + 严重
      expect(result.format).toBe('json');
      expect(result.report).toBe(result.json);
      expect(result.markdown).toContain('### 严重');
      expect(result.usage.cachedTokens).toBe(10);
      expect(existsSync(result.reportPath)).toBe(true);
      expect(readFileSync(result.reportPath, 'utf8')).toBe(result.json);
      const prompt = lastUserMessage(env.model, 0);
      expect(prompt).toContain('syntax_error.py');
      expect(prompt).toContain('1 | def broken()');
      expect(prompt).toContain('2 |     pass');
      const reviews = env.storage.reviews.list();
      expect(reviews).toHaveLength(1);
      expect(reviews[0]?.runId).toBe(result.runId);
      expect(reviews[0]?.result).toEqual(result.result);
      expect(reviews[0]?.workspaceId).toBeDefined();
      expect(env.storage.sessions.getSession(result.sessionId)?.workspaceId).toBe(reviews[0]?.workspaceId);
      const storedTools = JSON.parse(
        env.storage.sessions.getSession(result.sessionId)?.toolsCanonicalJson ?? '[]',
      ) as Array<{ name: string }>;
      expect(storedTools.map((tool) => tool.name).sort()).toEqual([
        'glob',
        'grep',
        'list_dir',
        'memory_search',
        'read_file',
      ]);
      expect(env.storage.sessions.listRuns(result.sessionId)[0]?.kind).toBe('review');
      expect(
        env.storage.sessions
          .listEvents(result.sessionId)
          .find((event) => event.type === 'run.started')?.data,
      ).toMatchObject({ kind: 'review' });
      // Markdown mode never uses exit code 1 even with 严重 findings.
      const mdRunner = createReviewRunner({
        storage: env.storage,
        context: env.context,
        llm: new ScriptedChatModel([
          { content: reviewJson({ file: 'syntax_error.py', findings: [{ severity: '严重' }] }) },
        ]),
        reportDir: env.reportDir,
      });
      const md = await mdRunner.run({ paths: [file], cwd: env.base.root });
      expect(md.format).toBe('markdown');
      expect(md.exitCode).toBe(0);
      expect(md.report).toBe(md.markdown);

      // Default chat send on the review session is rejected before any run is created.
      const chatAgent = createSessionAgent({
        sessionId: result.sessionId,
        storage: env.storage,
        context: env.context,
        permission: createPermissionEngine({
          store: env.storage.approvals,
          workspace: env.base.workspace,
        }),
        workspace: env.base.workspace,
        dataDir: env.base.dataDir,
        llm: new ScriptedChatModel([{ content: 'should not run' }]),
      });
      await expect(chatAgent.sendMessage({ text: '继续这个审查会话' })).rejects.toMatchObject({
        code: 'review_session_read_only',
      });
      expect(
        env.storage.sessions.listRuns(result.sessionId).filter((run) => run.kind === 'chat'),
      ).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });

  it('resolves the default review model lazily on each run and lets explicit requests override it', async () => {
    const base = makeWorkspace('review-lazy-model');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 100_000,
      });
      writeText(base.root, 'a.py', 'print(1)\n');
      const model = new ScriptedChatModel([
        { content: reviewJson({ file: 'a.py' }) },
        { content: reviewJson({ file: 'a.py' }) },
        { content: reviewJson({ file: 'a.py' }) },
      ]);
      let currentDefault = 'Kimi/kimi-k3';
      const runner = createReviewRunner({
        storage,
        context,
        llm: model,
        modelRef: () => currentDefault,
        reportDir: path.join(base.dataDir, 'reports'),
      });
      const first = await runner.run({ paths: ['a.py'], cwd: base.root });
      expect(storage.sessions.getSession(first.sessionId)?.modelRef).toBe('Kimi/kimi-k3');
      currentDefault = 'OpenAI/gpt-6-astra';
      const second = await runner.run({ paths: ['a.py'], cwd: base.root });
      expect(storage.sessions.getSession(second.sessionId)?.modelRef).toBe('OpenAI/gpt-6-astra');
      const third = await runner.run({
        paths: ['a.py'],
        cwd: base.root,
        modelRef: 'Explicit/model',
      });
      expect(storage.sessions.getSession(third.sessionId)?.modelRef).toBe('Explicit/model');
    } finally {
      storage.close();
    }
  });

  it('scopes memory_search and pinned memory to the review session workspace', async () => {
    const base = makeWorkspace('review-project-memory');
    const storage = createStorage({ dataDir: base.dataDir });
    try {
      const context = createContextManager({
        database: storage.database,
        sessions: storage.sessions,
        maxContextTokens: 100_000,
      });
      const workspace = storage.workspaces.create({
        path: base.root,
        pathReal: base.workspace.rootReal,
        name: 'review-memory-ws',
      });
      const otherWorkspace = storage.workspaces.create({
        path: `${base.root}-other`,
        pathReal: `${base.root}-other`,
        name: 'other-ws',
      });
      const memory = createMemoryService({
        database: storage.database,
        store: storage.memories,
        appHome: base.dataDir,
        mirrorEnabled: false,
      });
      await memory.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.db',
          content: '项目专用记忆：数据库使用 SQLite WAL 模式',
          evidence: ['file:README.md'],
        },
        { origin: 'user', source: 'user', projectId: workspace.id },
      );
      await memory.remember(
        {
          kind: 'semantic',
          scope: 'project',
          key: 'project.other',
          content: '其他项目记忆：数据库不应出现',
          evidence: ['file:README.md'],
        },
        { origin: 'user', source: 'user', projectId: otherWorkspace.id },
      );
      const model = new ScriptedChatModel([
        {
          content: '',
          toolCalls: [
            { id: 'call_mem_project', name: 'memory_search', arguments: { query: '数据库', scope: 'project' } },
            { id: 'call_mem_all', name: 'memory_search', arguments: { query: '数据库' } },
          ],
          usage: { inputTokens: 20, outputTokens: 5 },
        },
        { content: reviewJson({ file: 'a.py' }) },
      ]);
      writeText(base.root, 'a.py', 'print(1)\n');
      const runner = createReviewRunner({
        storage,
        context,
        llm: model,
        memory,
        reportDir: path.join(base.dataDir, 'reports'),
      });
      const result = await runner.run({ paths: ['a.py'], cwd: base.root });
      expect(result.kind).toBe('inline');
      const toolMessages = (model.calls[1]?.messages ?? []).filter((message) => message.role === 'tool');
      expect(toolMessages).toHaveLength(2);
      for (const message of toolMessages) {
        expect(message.content).toContain('项目专用记忆：数据库使用 SQLite WAL 模式');
        expect(message.content).not.toContain('其他项目记忆：数据库不应出现');
      }
      const injected = storage.sessions
        .listMessages(result.sessionId)
        .filter((message) => message.kind === 'internal_memory');
      expect(
        injected.some((message) => message.content.includes('项目专用记忆：数据库使用 SQLite WAL 模式')),
      ).toBe(true);
      expect(injected.some((message) => message.content.includes('其他项目记忆：数据库不应出现'))).toBe(false);
    } finally {
      storage.close();
    }
  });

  it('reviews stdin with <stdin> and reports a 200-line cap from read_file for large files', async () => {
    const env = setupReview('review-stdin', [
      { content: reviewJson({ file: '<stdin>', findings: [{ severity: '一般', location: '<stdin>:3' }] }) },
    ]);
    try {
      const result = await env.runner.run({
        stdin: 'line1\nline2\nline3\n',
        cwd: env.base.root,
      });
      expect(result.kind).toBe('stdin');
      expect(result.target.files).toEqual(['<stdin>']);
      expect(result.result.files[0]?.file).toBe('<stdin>');
      expect(lastUserMessage(env.model, 0)).toContain('   1 | line1');
      expect(lastUserMessage(env.model, 0)).toContain('   2 | line2');
      expect(lastUserMessage(env.model, 0)).toContain('   3 | line3');
      const stdinTools = env.model.calls[0]?.options?.tools?.map((tool) => tool.name) ?? [];
      expect(stdinTools).toEqual(['glob', 'grep', 'list_dir', 'memory_search', 'read_file']);
      expect(stdinTools).not.toContain('run_command');
    } finally {
      env.storage.close();
    }
  });

  it('rejects binary single files and credential paths with exit code 2 semantics', async () => {
    const env = setupReview('review-binary', []);
    try {
      const binary = writeText(env.base.root, 'binary.bin', Buffer.from([0, 1, 2, 3, 0, 255]));
      let error: unknown;
      try {
        await env.runner.run({ paths: [binary], cwd: env.base.root });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ReviewError);
      expect((error as ReviewError).code).toBe('unsupported_file');
      expect((error as ReviewError).exitCode).toBe(2);
      expect(env.model.calls).toHaveLength(0);

      const envPath = writeText(env.base.root, '.env', 'API_KEY=sk-secret-value\n');
      let credentialError: unknown;
      try {
        await env.runner.run({ paths: [envPath], cwd: env.base.root });
      } catch (caught) {
        credentialError = caught;
      }
      expect(credentialError).toBeInstanceOf(ReviewError);
      expect((credentialError as ReviewError).code).toBe('permission_denied');
    } finally {
      env.storage.close();
    }
  });

  it('handles empty files, UTF-16/BOM and GBK text files', async () => {
    const env = setupReview('review-encoding', [
      { content: reviewJson({ file: 'empty.py' }) },
      { content: reviewJson({ file: 'utf16.py', findings: [{ severity: '建议', location: 'utf16.py:1' }] }) },
      { content: reviewJson({ file: 'gbk.py', findings: [{ severity: '一般', location: 'gbk.py:1' }] }) },
    ]);
    try {
      const empty = writeText(env.base.root, 'empty.py', '');
      const emptyResult = await env.runner.run({ paths: [empty], cwd: env.base.root });
      expect(emptyResult.result.files[0]?.file).toBe('empty.py');
      expect(lastUserMessage(env.model, 0)).toContain('（空文件）');

      const utf16 = writeText(
        env.base.root,
        'utf16.py',
        Buffer.from('\ufeff# 中文注释\nprint("你好")\n', 'utf16le'),
      );
      const utf16Result = await env.runner.run({ paths: [utf16], cwd: env.base.root });
      expect(utf16Result.result.files[0]?.findings[0]?.severity).toBe('建议');
      expect(lastUserMessage(env.model, 1)).toContain('中文注释');

      // GBK bytes for "# 中文\n" (no UTF-8 BOM; encoding detection fallback).
      const gbk = writeText(env.base.root, 'gbk.py', Buffer.from([0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a]));
      const gbkResult = await env.runner.run({ paths: [gbk], cwd: env.base.root });
      expect(gbkResult.result.files[0]?.file).toBe('gbk.py');
      expect(lastUserMessage(env.model, 2)).toContain('中文');
    } finally {
      env.storage.close();
    }
  });

  it('rejects credential-directory roots (.ssh file/dir/stdin) and keeps credential files out of inline prompts', async () => {
    const env = setupReview('review-credential-root', []);
    try {
      const sshConfig = writeText(env.base.root, '.ssh/config', 'Host example\n  User git\n');
      for (const request of [
        { paths: [sshConfig], cwd: env.base.root },
        { paths: [path.dirname(sshConfig)], cwd: env.base.root },
        { stdin: 'Host example\n', cwd: path.dirname(sshConfig) },
      ]) {
        let error: unknown;
        try {
          await env.runner.run(request);
        } catch (caught) {
          error = caught;
        }
        expect(error).toBeInstanceOf(ReviewError);
        expect((error as ReviewError).code).toBe('permission_denied');
      }
      expect(env.model.calls).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });

  it('isolates bad explicit files in --per-file mode and reviews the remaining files', async () => {
    const env = setupReview('review-per-file-bad', [
      { content: reviewJson({ file: 'good.py', findings: [{ severity: '一般', location: 'good.py:1' }] }) },
    ]);
    try {
      const good = writeText(env.base.root, 'good.py', 'x = 1\n');
      const bad = writeText(env.base.root, 'bad.bin', Buffer.from([0, 0, 1, 2]));
      const result = await env.runner.run({
        paths: [bad, good],
        cwd: env.base.root,
        perFile: true,
      });
      expect(result.kind).toBe('per-file');
      expect(result.result.files.map((file) => file.file)).toEqual(['bad.bin', 'good.py']);
      expect(result.result.files[0]?.summary).toContain('审查失败');
      expect(result.result.files[1]?.findings).toHaveLength(1);
      expect(result.result.summary).toContain('成功 1');
      expect(result.result.summary).toContain('失败 1');
      expect(env.model.calls).toHaveLength(1);
    } finally {
      env.storage.close();
    }
  });

  it('supports explicit credential allow rules for project read_file while persisting masked output', async () => {
    const env = setupReview(
      'review-credential-rule',
      [
        {
          content: '',
          toolCalls: [{ id: 'call_env', name: 'read_file', arguments: { path: '.env' } }],
          usage: { inputTokens: 10, outputTokens: 2 },
        },
        { content: reviewJson({ file: '.env' }), usage: { inputTokens: 12, outputTokens: 3 } },
      ],
      {
        rules: [
          {
            tools: ['read_file'],
            pathGlob: '.env',
            credential: true,
            effect: 'allow',
            scope: 'global',
          },
        ],
      },
    );
    try {
      writeText(env.base.root, '.env', 'API_KEY=sk-secret-value-123456\n');
      writeText(env.base.root, 'a.py', 'x = 1\n');
      const result = await env.runner.run({ paths: [env.base.root], cwd: env.base.root });
      expect(result.kind).toBe('project');
      const toolMessage = env.storage.sessions
        .listMessages(result.sessionId)
        .find((message) => message.role === 'tool');
      expect(toolMessage?.content).not.toContain('sk-secret-value-123456');
      expect(toolMessage?.content).toContain('***');
      // The active run still gets the raw value in memory for reasoning.
      const secondToolMessage = env.model.calls[1]?.messages.find((message) => message.role === 'tool');
      expect(secondToolMessage?.content).toContain('sk-secret-value-123456');
    } finally {
      env.storage.close();
    }
  });

  it('reviews a project directory with restricted read-only tools and skips ignored/hidden/binary files', async () => {
    const env = setupReview('review-project', [
      {
        content: reviewJson({ file: 'src/a.ts', findings: [{ severity: '一般', location: 'src/a.ts:2' }] }),
      },
    ]);
    try {
      writeText(env.base.root, 'src/a.ts', 'const a = 1;\nconsole.log(a);\n');
      writeText(env.base.root, 'src/b.ts', 'export const b = 2;\n');
      writeText(env.base.root, '.hidden.ts', 'hidden\n');
      writeText(env.base.root, 'node_modules/pkg/index.js', 'ignored\n');
      writeText(env.base.root, '.gitignore', 'ignored.txt\n');
      writeText(env.base.root, 'ignored.txt', 'ignored by gitignore\n');
      writeText(env.base.root, 'src/data.bin', Buffer.from([0, 0, 0, 1]));
      writeText(env.base.root, 'src/.env', 'TOKEN=secret\n');
      writeText(env.base.root, 'src/.nested-hidden/secret.ts', 'hidden dir\n');
      const result = await env.runner.run({ paths: [env.base.root], cwd: env.base.root });
      expect(result.kind).toBe('project');
      expect(result.target.files).toEqual(['src/a.ts', 'src/b.ts']);
      const prompt = lastUserMessage(env.model, 0);
      expect(prompt).toContain('- src/a.ts');
      expect(prompt).toContain('- src/b.ts');
      expect(prompt).not.toContain('.hidden.ts');
      expect(prompt).not.toContain('node_modules');
      expect(prompt).not.toContain('ignored.txt');
      expect(prompt).not.toContain('data.bin');
      expect(prompt).not.toContain('nested-hidden');
      const toolNames = env.model.calls[0]?.options?.tools?.map((tool) => tool.name) ?? [];
      expect(toolNames).toEqual(['glob', 'grep', 'list_dir', 'memory_search', 'read_file']);
      expect(toolNames).not.toContain('run_command');
      expect(toolNames).not.toContain('write_file');
    } finally {
      env.storage.close();
    }
  });

  it('with --allow-exec exposes run_command but headless auto denies a medium-risk command', async () => {
    const env = setupReview('review-exec', [
      {
        content: '',
        toolCalls: [
          {
            id: 'call_cmd',
            name: 'run_command',
            arguments: { command: 'pnpm test', purpose: '运行测试' },
          },
        ],
        usage: { inputTokens: 30, outputTokens: 5 },
      },
      { content: reviewJson({ file: 'a.ts' }), usage: { inputTokens: 40, outputTokens: 10 } },
    ]);
    try {
      writeText(env.base.root, 'a.ts', 'export const a = 1;\n');
      const result = await env.runner.run({
        paths: [env.base.root],
        cwd: env.base.root,
        allowExec: true,
        permissionMode: 'auto',
      });
      expect(result.kind).toBe('project');
      const firstTools = env.model.calls[0]?.options?.tools?.map((tool) => tool.name) ?? [];
      expect(firstTools).toContain('run_command');
      const secondCall = env.model.calls[1]?.messages ?? [];
      const toolMessage = secondCall.find((message) => message.role === 'tool');
      expect(toolMessage?.content).toContain('非交互/headless');
      expect(toolMessage?.content).toContain('已自动拒绝');
      expect(env.storage.approvals.list()).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });

  it('runs low-risk commands in full mode but still denies them in ask mode (headless)', async () => {
    const env = setupReview(
      'review-exec-modes',
      [
        {
          content: '',
          toolCalls: [
            {
              id: 'call_cmd',
              name: 'run_command',
              arguments: { command: 'node --version', purpose: '查看 Node 版本' },
            },
          ],
        },
        { content: reviewJson({ file: 'a.ts' }) },
        {
          content: '',
          toolCalls: [
            {
              id: 'call_cmd_ask',
              name: 'run_command',
              arguments: { command: 'node --version', purpose: '查看 Node 版本' },
            },
          ],
        },
        { content: reviewJson({ file: 'a.ts' }) },
      ],
      { env: process.env },
    );
    try {
      writeText(env.base.root, 'a.ts', 'export const a = 1;\n');
      const full = await env.runner.run({
        paths: [env.base.root],
        cwd: env.base.root,
        allowExec: true,
        permissionMode: 'full',
      });
      expect(full.kind).toBe('project');
      const fullToolMessage = env.model.calls[1]?.messages.find((message) => message.role === 'tool');
      expect(fullToolMessage?.content).not.toContain('错误：');
      expect(fullToolMessage?.content).toContain('v');

      const ask = await env.runner.run({
        paths: [env.base.root],
        cwd: env.base.root,
        allowExec: true,
        permissionMode: 'ask',
      });
      expect(ask.kind).toBe('project');
      const askToolMessage = env.model.calls[3]?.messages.find((message) => message.role === 'tool');
      expect(askToolMessage?.content).toContain('非交互/headless');
      expect(askToolMessage?.content).toContain('已自动拒绝');
    } finally {
      env.storage.close();
    }
  });

  it('uses the file parent as root for inline files, truncates at 2000 lines and denies dataDir roots', async () => {
    const env = setupReview('review-roots', [
      { content: reviewJson({ file: 'a.py' }) },
      { content: reviewJson({ file: 'big.py' }) },
    ]);
    try {
      const nested = writeText(env.base.root, 'nested/deep/a.py', 'x = 1\n');
      const nestedResult = await env.runner.run({ paths: [nested], cwd: env.base.root });
      expect(nestedResult.target.root).toBe(path.dirname(nested));
      expect(nestedResult.target.files).toEqual(['a.py']);
      expect(nestedResult.result.files[0]?.file).toBe('a.py');

      const bigLines = Array.from({ length: 2005 }, (_, index) => `line_${String(index + 1)} = ${String(index + 1)}`);
      const big = writeText(env.base.root, 'big.py', `${bigLines.join('\n')}\n`);
      const bigResult = await env.runner.run({ paths: [big], cwd: env.base.root });
      expect(bigResult.kind).toBe('inline');
      const bigPrompt = lastUserMessage(env.model, 1);
      expect(bigPrompt).toContain('内容因行数/字节上限被截断');
      expect(bigPrompt).toContain('还有更多内容');

      let dataDirError: unknown;
      try {
        await env.runner.run({ paths: [env.base.dataDir], cwd: env.base.root });
      } catch (caught) {
        dataDirError = caught;
      }
      expect(dataDirError).toBeInstanceOf(ReviewError);
      expect((dataDirError as ReviewError).code).toBe('permission_denied');
    } finally {
      env.storage.close();
    }
  });

  it('honors project scan scale gates and reports truncation', async () => {
    const env = setupReview('review-gate', [
      { content: reviewJson({ file: 'a.py' }) },
    ]);
    try {
      writeText(env.base.root, 'a.py', 'a = 1\n');
      writeText(env.base.root, 'b.py', 'b = 2\n');
      writeText(env.base.root, 'c.py', 'c = 3\n');
      const result = await env.runner.run({
        paths: [env.base.root],
        cwd: env.base.root,
        maxFiles: 1,
      });
      expect(result.kind).toBe('project');
      expect(result.target.truncated).toBe(true);
      expect(result.target.files).toEqual(['a.py']);
      expect(lastUserMessage(env.model, 0)).toContain('清单可能不完整');
    } finally {
      env.storage.close();
    }
  });

  it('retries once on invalid ReviewResult JSON and succeeds without storing the invalid attempt', async () => {
    const env = setupReview('review-retry', [
      { content: 'not a json object' },
      { content: reviewJson({ file: 'a.ts', findings: [{ severity: '严重', location: 'a.ts:1' }] }) },
    ]);
    try {
      const file = writeText(env.base.root, 'a.ts', 'const a = 1;\n');
      const result = await env.runner.run({ paths: [file], cwd: env.base.root, format: 'json' });
      expect(env.model.calls).toHaveLength(2);
      expect(result.exitCode).toBe(1);
      expect(lastUserMessage(env.model, 1)).toContain('未通过 ReviewResult');
      expect(env.storage.reviews.list()).toHaveLength(1);
      expect(env.storage.reviews.list()[0]?.runId).toBe(result.runId);
    } finally {
      env.storage.close();
    }
  });

  it('retries once when files/summary violate the non-empty ReviewResult contract', async () => {
    const env = setupReview('review-empty-summary', [
      {
        content: JSON.stringify({
          files: [{ file: 'a.ts', findings: [], summary: '' }],
          summary: '   ',
        }),
      },
      { content: reviewJson({ file: 'a.ts' }) },
    ]);
    try {
      const file = writeText(env.base.root, 'a.ts', 'const a = 1;\n');
      const result = await env.runner.run({ paths: [file], cwd: env.base.root });
      expect(env.model.calls).toHaveLength(2);
      expect(result.result.summary).toBe('整体摘要');
      const retryPrompt = lastUserMessage(env.model, 1);
      expect(retryPrompt).toContain('未通过 ReviewResult');
      expect(retryPrompt).toContain('summary');
    } finally {
      env.storage.close();
    }
  });

  it('fails with exit code 2 when both attempts produce invalid ReviewResult', async () => {
    const env = setupReview('review-invalid', [
      { content: '{"files": []}' },
      { content: 'still bad' },
    ]);
    try {
      const file = writeText(env.base.root, 'a.ts', 'const a = 1;\n');
      let error: unknown;
      try {
        await env.runner.run({ paths: [file], cwd: env.base.root });
      } catch (caught) {
        error = caught;
      }
      expect(error).toBeInstanceOf(ReviewError);
      expect((error as ReviewError).code).toBe('invalid_model_output');
      expect((error as ReviewError).exitCode).toBe(2);
      expect(env.storage.reviews.list()).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });

  it('runs --per-file in isolated sessions and merges results with failure isolation', async () => {
    const env = setupReview('review-per-file', [
      { content: reviewJson({ file: 'a.py', findings: [{ severity: '一般', location: 'a.py:1' }] }) },
      { content: 'bad output 1' },
      { content: 'bad output 2' },
    ]);
    try {
      writeText(env.base.root, 'a.py', 'a = 1\n');
      writeText(env.base.root, 'b.py', 'b = 2\n');
      const result = await env.runner.run({
        paths: [env.base.root],
        cwd: env.base.root,
        perFile: true,
      });
      expect(result.kind).toBe('per-file');
      expect(result.target).toMatchObject({ kind: 'per-file', files: ['a.py', 'b.py'] });
      expect(result.result.files.map((file) => file.file)).toEqual(['a.py', 'b.py']);
      expect(result.result.files[0]?.findings).toHaveLength(1);
      expect(result.result.files[1]?.summary).toContain('审查失败');
      expect(result.result.summary).toContain('成功 1');
      expect(result.result.summary).toContain('失败 1');
      expect(result.exitCode).toBe(0);
      expect(env.model.calls).toHaveLength(3);
      // Each file has an isolated session/context with the restricted read-only toolset.
      const perFileTools = env.model.calls[0]?.options?.tools?.map((tool) => tool.name) ?? [];
      expect(perFileTools).toContain('read_file');
      expect(perFileTools).not.toContain('run_command');
      expect(perFileTools).not.toContain('write_file');
      expect(lastUserMessage(env.model, 0)).toContain('a = 1');
      expect(lastUserMessage(env.model, 1)).toContain('b = 2');
      const sessions = env.storage.sessions.listSessions();
      expect(sessions.length).toBeGreaterThanOrEqual(2);
      expect(env.storage.reviews.list()).toHaveLength(1);
      expect(env.storage.reviews.list()[0]?.kind).toBe('per-file');
    } finally {
      env.storage.close();
    }
  });

  it('uses a common parent as root for multiple paths and exposes review findings in session export', async () => {
    const env = setupReview('review-multi', [
      {
        content: JSON.stringify({
          files: [
            {
              file: 'src\\a.py',
              findings: [
                {
                  severity: '严重',
                  location: 'src\\a.py:1',
                  issue: '严重问题',
                  suggestion: '修复',
                  uncertain: false,
                },
              ],
              summary: 'a',
            },
            {
              file: 'tests\\b.py',
              findings: [],
              summary: 'b',
            },
          ],
          summary: '多路径',
        }),
      },
    ]);
    try {
      const a = writeText(env.base.root, 'src/a.py', 'x = 1\n');
      const b = writeText(env.base.root, 'tests/b.py', 'y = 2\n');
      const result = await env.runner.run({
        paths: [a, b],
        cwd: env.base.root,
        format: 'json',
      });
      expect(result.kind).toBe('project');
      expect(result.target.files).toEqual(['src/a.py', 'tests/b.py']);
      expect(result.result.files.map((file) => file.file)).toEqual(['src/a.py', 'tests/b.py']);
      expect(result.result.files[0]?.findings[0]?.location).toBe('src/a.py:1');
      expect(result.exitCode).toBe(1);
      const service = createSessionService({
        database: env.storage.database,
        sessions: env.storage.sessions,
        snapshots: env.storage.snapshots,
        context: env.context,
        reviews: env.storage.reviews,
      });
      const exported = service.exportSessionData(result.sessionId);
      expect(exported.findings).toHaveLength(1);
      expect(exported.findings[0]).toMatchObject({
        file: 'src/a.py',
        severity: '严重',
        issue: '严重问题',
        runId: result.runId,
      });
      expect(service.exportSession(result.sessionId, 'md')).toContain('## 审查发现');
    } finally {
      env.storage.close();
    }
  });

  it('keeps inline file and stdin prompts within the 2000-line / 64 KiB budget', async () => {
    const env = setupReview('review-large-inline', [
      { content: reviewJson({ file: 'huge.ts' }) },
      { content: reviewJson({ file: '<stdin>' }) },
    ]);
    try {
      const hugeLine = 'x'.repeat(2000);
      const huge = writeText(
        env.base.root,
        'huge.ts',
        `${Array.from({ length: 2000 }, () => hugeLine).join('\n')}\n`,
      );
      const fileResult = await env.runner.run({ paths: [huge], cwd: env.base.root });
      expect(fileResult.kind).toBe('inline');
      expect(env.model.calls).toHaveLength(1);
      const filePrompt = lastUserMessage(env.model, 0);
      expect(Buffer.byteLength(filePrompt, 'utf8')).toBeLessThanOrEqual(
        INLINE_REVIEW_MAX_CONTENT_BYTES + 4096,
      );
      expect(filePrompt).toContain('内容因行数/字节上限被截断');
      expect(filePrompt).toContain('还有更多内容');
      // Only a bounded prefix of the 2000 long lines is embedded.
      const embeddedLongLines = filePrompt.split('\n').filter((line) => line.includes(hugeLine));
      expect(embeddedLongLines.length).toBeGreaterThan(0);
      expect(embeddedLongLines.length).toBeLessThan(40);

      const stdinResult = await env.runner.run({
        stdin: Array.from({ length: 2000 }, () => hugeLine).join('\n'),
        cwd: env.base.root,
      });
      expect(stdinResult.kind).toBe('stdin');
      expect(env.model.calls).toHaveLength(2);
      const stdinPrompt = lastUserMessage(env.model, 1);
      expect(Buffer.byteLength(stdinPrompt, 'utf8')).toBeLessThanOrEqual(
        INLINE_REVIEW_MAX_CONTENT_BYTES + 4096,
      );
      expect(stdinPrompt).toContain('内容因行数/字节上限被截断');
      expect(stdinPrompt).toContain('字节上限约束');
      const stdinEmbedded = stdinPrompt.split('\n').filter((line) => line.includes(hugeLine));
      expect(stdinEmbedded.length).toBeGreaterThan(0);
      expect(stdinEmbedded.length).toBeLessThan(40);
    } finally {
      env.storage.close();
    }
  });

  it('maps read_file error text to review error codes (oversize is unsupported_file)', () => {
    expect(
      classifyReviewReadFailure(
        '错误：文件过大（10 字节，上限 10 MiB），请使用 grep 或 run_command 分段处理。',
      ),
    ).toBe('unsupported_file');
    expect(classifyReviewReadFailure('错误：路径是目录，不是文件：src（请使用 list_dir）')).toBe(
      'unsupported_file',
    );
    expect(
      classifyReviewReadFailure(
        '错误：不支持读取 PDF 文件（PDF 为二进制格式，请使用专用工具处理）。',
      ),
    ).toBe('unsupported_file');
    expect(
      classifyReviewReadFailure('错误：文件看起来是二进制文件（检测到 NUL 字节），不支持作为文本读取；请勿继续读取。'),
    ).toBe('unsupported_file');
    expect(classifyReviewReadFailure('错误：文件不存在：a.ts')).toBe('not_found');
    expect(classifyReviewReadFailure('错误：文件不存在：编码.py')).toBe('not_found');
    expect(classifyReviewReadFailure('错误：BOM 声明的编码 UTF-16 解码失败（文件可能已损坏）')).toBe(
      'unsupported_file',
    );
    expect(classifyReviewReadFailure('错误：禁止访问该路径')).toBe('permission_denied');
    expect(classifyReviewReadFailure('错误：数据目录禁止访问：C:/data')).toBe('permission_denied');
    expect(
      classifyReviewReadFailure('错误：无法解析路径的真实路径（拒绝访问）：EACCES'),
    ).toBe('permission_denied');
    expect(classifyReviewReadFailure('错误：路径超出工作区范围：../x')).toBe('permission_denied');
    expect(classifyReviewReadFailure('错误：读取文件失败：EACCES: permission denied')).toBe(
      'permission_denied',
    );
    expect(classifyReviewReadFailure('错误：读取文件失败：EIO')).toBe('io_error');
  });

  it('classifies storage/database, programming and I/O failures separately', async () => {
    const env = setupReview('review-error-classify', [
      { content: reviewJson({ file: 'a.ts' }) },
      { content: reviewJson({ file: 'a.ts' }) },
      { content: reviewJson({ file: 'a.ts' }) },
      { content: reviewJson({ file: 'a.ts' }) },
    ]);
    try {
      const file = writeText(env.base.root, 'a.ts', 'const a = 1;\n');
      const originalCreate = env.storage.reviews.create;
      const originalAppend = env.storage.sessions.appendMessage;

      env.storage.reviews.create = async () => {
        throw new StorageError('模拟数据库写入失败', 'io_error');
      };
      const storageError = await captureError(() =>
        env.runner.run({ paths: [file], cwd: env.base.root }),
      );
      expect(storageError).toBeInstanceOf(ReviewError);
      expect((storageError as ReviewError).code).toBe('storage_error');
      expect((storageError as ReviewError).exitCode).toBe(2);
      expect((storageError as ReviewError).message).toContain('审查存储失败');

      env.storage.reviews.create = async () => {
        throw Object.assign(new Error('SQLITE_BUSY: database is locked'), {
          name: 'SqliteError',
          code: 'SQLITE_BUSY',
        });
      };
      const dbError = await captureError(() =>
        env.runner.run({ paths: [file], cwd: env.base.root }),
      );
      expect((dbError as ReviewError).code).toBe('storage_error');

      env.storage.reviews.create = async () => {
        throw new TypeError('undefined is not a function');
      };
      const programmingError = await captureError(() =>
        env.runner.run({ paths: [file], cwd: env.base.root }),
      );
      expect(programmingError).toBeInstanceOf(ReviewError);
      expect((programmingError as ReviewError).code).toBe('internal_error');
      expect((programmingError as ReviewError).exitCode).toBe(2);
      expect((programmingError as ReviewError).message).toContain('审查内部错误');

      env.storage.reviews.create = originalCreate;
      env.storage.sessions.appendMessage = async () => {
        throw new StorageError('模拟会话持久化失败', 'conflict');
      };
      const sendStorageError = await captureError(() =>
        env.runner.run({ paths: [file], cwd: env.base.root }),
      );
      expect(sendStorageError).toBeInstanceOf(ReviewError);
      expect((sendStorageError as ReviewError).code).toBe('storage_error');
      env.storage.sessions.appendMessage = originalAppend;

      writeText(env.base.root, 'blocker', 'not a directory');
      const ioRunner = createReviewRunner({
        storage: env.storage,
        context: env.context,
        llm: new ScriptedChatModel([{ content: reviewJson({ file: 'a.ts' }) }]),
        reportDir: path.join(env.base.root, 'blocker'),
      });
      const ioError = await captureError(() =>
        ioRunner.run({ paths: [file], cwd: env.base.root }),
      );
      expect(ioError).toBeInstanceOf(ReviewError);
      expect((ioError as ReviewError).code).toBe('io_error');
      expect((ioError as ReviewError).exitCode).toBe(2);
      expect((ioError as ReviewError).message).toContain('审查执行失败');
    } finally {
      env.storage.close();
    }
  });

  it('classifies TaskError codes from failed model runs (finishReason=error)', async () => {
    const env = setupReview('review-task-error-classify', [
      {
        error: Object.assign(new Error('SQLITE_BUSY: database is locked'), {
          name: 'SqliteError',
          code: 'SQLITE_BUSY',
        }),
      },
      { error: new TypeError('undefined is not a function') },
      { error: Object.assign(new Error('permission denied'), { code: 'EACCES', syscall: 'open' }) },
      { error: new StorageError('记录不存在', 'not_found') },
      {
        error: new LLMError({
          code: 'not_found',
          status: 404,
          retryable: false,
          message: '模型或接口不存在（HTTP 404）：请检查模型名与 base_url。',
        }),
      },
    ]);
    try {
      const file = writeText(env.base.root, 'a.ts', 'const a = 1;\n');
      const expected: Array<{ code: string; prefix: string }> = [
        { code: 'storage_error', prefix: '审查存储失败' },
        { code: 'internal_error', prefix: '审查内部错误' },
        { code: 'io_error', prefix: '审查执行失败' },
        { code: 'storage_error', prefix: '审查存储失败' },
        { code: 'model_error', prefix: '审查模型运行失败' },
      ];
      for (const [index, expectation] of expected.entries()) {
        const error = await captureError(() =>
          env.runner.run({ paths: [file], cwd: env.base.root }),
        );
        expect(error).toBeInstanceOf(ReviewError);
        expect((error as ReviewError).code).toBe(expectation.code);
        expect((error as ReviewError).exitCode).toBe(2);
        expect((error as ReviewError).message).toContain(expectation.prefix);
        expect(env.model.calls).toHaveLength(index + 1);
      }
    } finally {
      env.storage.close();
    }
  });

  it('masks obvious secrets in persisted report artifacts and review records', async () => {
    const env = setupReview('review-secret-mask', [
      {
        content: reviewJson({
          file: 'a.py',
          findings: [
            {
              severity: '严重',
              issue: '发现泄露的 sk-test-secret-123456',
              suggestion: '移除 password=supersecret',
            },
          ],
          summary: '摘要包含 sk-test-secret-123456',
          topSummary: '包含 sk-test-secret-123456',
        }),
      },
    ]);
    try {
      writeText(env.base.root, 'a.py', 'print(1)\n');
      const result = await env.runner.run({
        paths: ['a.py'],
        cwd: env.base.root,
        format: 'markdown',
      });
      expect(result.result.summary).toContain('sk-***');
      expect(result.result.summary).not.toContain('sk-test-secret-123456');
      expect(result.result.files[0]?.summary).not.toContain('sk-test-secret-123456');
      expect(result.result.files[0]?.findings[0]?.issue).not.toContain('sk-test-secret-123456');
      expect(result.result.files[0]?.findings[0]?.suggestion).not.toContain('supersecret');
      const onDisk = readFileSync(result.reportPath, 'utf8');
      expect(onDisk).not.toContain('sk-test-secret-123456');
      expect(onDisk).not.toContain('supersecret');
      const stored = env.storage.reviews.getByRunId(result.runId);
      expect(JSON.stringify(stored)).not.toContain('sk-test-secret-123456');
      expect(JSON.stringify(stored)).not.toContain('supersecret');
    } finally {
      env.storage.close();
    }
  });
});
