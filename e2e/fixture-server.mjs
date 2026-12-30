// Playwright fixture server: real Hono server + real core runtime with an
// in-process scripted ChatModelPort (no network/API key needed).
import { readdirSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from '../packages/server/dist/index.js';
import { removeFixtureRoot, runFixtureServer } from './fixture-home.mjs';

const USAGE = { inputTokens: 120, outputTokens: 30, cachedTokens: 60 };
const REVIEW_RESULT = {
  files: [
    {
      file: 'buggy.py',
      findings: [
        {
          severity: '严重',
          location: 'buggy.py:1-2',
          issue: '可能除以零',
          suggestion: '检查分母后再相除',
        },
      ],
      summary: '存在除零风险',
    },
  ],
  summary: '发现 1 个严重问题',
};

const REVIEW_RESULT_NESTED = {
  files: [
    {
      file: 'nested.py',
      findings: [
        {
          severity: '严重',
          location: 'nested.py:1',
          issue: '嵌套文件除零风险',
          suggestion: '检查分母后再相除',
        },
      ],
      summary: '存在除零风险',
    },
  ],
  summary: '发现 1 个严重问题',
};

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function isInternalMessage(content) {
  const text = content.trimStart();
  return (
    text.startsWith('<agent_status') ||
    text.startsWith('<environment') ||
    text.startsWith('<memory_context') ||
    text.startsWith('[系统') ||
    text.startsWith('（')
  );
}

function lastRealUserIndex(messages) {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message.role === 'user' && !isInternalMessage(message.content)) {
      return index;
    }
  }
  return -1;
}

function createFakeModel() {
  let toolCallCounter = 0;

  function decide(messages) {
    const isReview = messages.some(
      (message) => message.role === 'system' && message.content.includes('代码审查助手'),
    );
    if (isReview) {
      // Inline reviews of a nested file use the directory as review root, so the
      // found location is relative to that root.
      const nested = messages.some(
        (message) =>
          message.role === 'user' && message.content.includes('file 字段必须是：nested.py'),
      );
      const text = JSON.stringify(nested ? REVIEW_RESULT_NESTED : REVIEW_RESULT);
      return { kind: 'review', text };
    }
    const userIndex = lastRealUserIndex(messages);
    const userText = userIndex >= 0 ? messages[userIndex].content : '';
    const after = userIndex >= 0 ? messages.slice(userIndex + 1) : messages;
    const toolMessages = after.filter((message) => message.role === 'tool');
    if (toolMessages.length > 0) {
      const toolText = toolMessages[toolMessages.length - 1].content;
      if (toolText.includes('已写入 hello.txt')) {
        return { kind: 'text', text: '已完成写入。' };
      }
      if (toolText.includes('big-output.txt')) {
        return { kind: 'text', text: '大文件读取完成。' };
      }
      if (toolText.includes('审批被拒绝') || toolText.includes('已拒绝')) {
        return { kind: 'text', text: '好的，已取消写入。' };
      }
      return { kind: 'text', text: '工具已执行。' };
    }
    if (userText.includes('large-output-test')) {
      toolCallCounter += 1;
      return {
        kind: 'tool',
        text: '读取大输出文件。',
        toolCalls: [
          {
            id: `call_read_${String(toolCallCounter)}`,
            name: 'read_file',
            arguments: JSON.stringify({ path: 'big-output.txt' }),
          },
        ],
      };
    }
    if (userText.includes('xss-test')) {
      return {
        kind: 'text',
        text: '**安全测试** <img src=x onerror="window.__xss=1"> [bad](javascript:window.__xss=2) <script>window.__xss=3</script>',
      };
    }
    if (userText.includes('highlight-test')) {
      return {
        kind: 'text',
        text: [
          '**高亮测试**',
          '',
          '```ts',
          'const answer: number = 42;',
          '// 注释',
          '```',
          '',
          '```unknownlang',
          'plain <script>window.__xss = 4</script>',
          '```',
        ].join('\n'),
      };
    }
    if (userText.includes('file-link-test')) {
      return {
        kind: 'text',
        text: [
          '**文件链接测试**',
          '',
          '查看 `longfile.py:60-62`、`buggy.py:2`、`bigfile.py:2050-2052`、`missing-file.py:3` 与 `.env:1`；普通文本 `not-a-path`、`console.log`、`Math.max` 不应成为链接。',
        ].join('\n'),
      };
    }
    if (userText.includes('请创建 hello.txt')) {
      toolCallCounter += 1;
      return {
        kind: 'tool',
        text: '我先创建文件。',
        toolCalls: [
          {
            id: `call_write_${String(toolCallCounter)}`,
            name: 'write_file',
            arguments: JSON.stringify({
              path: 'hello.txt',
              content: 'hello from e2e\n',
              purpose: '创建示例文件',
            }),
          },
        ],
      };
    }
    if (userText.includes('总结')) {
      return { kind: 'text', text: '已完成 hello.txt 的创建。' };
    }
    return { kind: 'text', text: `收到：${userText.slice(0, 40)}` };
  }

  function responseFor(plan) {
    if (plan.kind === 'tool') {
      return {
        content: plan.text,
        toolCalls: plan.toolCalls,
        usage: USAGE,
        finishReason: 'tool_calls',
      };
    }
    return { content: plan.text, usage: USAGE, finishReason: 'stop' };
  }

  async function* streamImpl(messages) {
    const plan = decide(messages);
    if (plan.kind === 'review') {
      const mid = Math.floor(plan.text.length / 2);
      yield { type: 'text', delta: plan.text.slice(0, mid) };
      yield { type: 'text', delta: plan.text.slice(mid) };
      yield { type: 'done', response: responseFor(plan) };
      return;
    }
    if (plan.kind === 'tool') {
      yield { type: 'text', delta: plan.text };
      yield { type: 'done', response: responseFor(plan) };
      return;
    }
    const text = plan.text;
    const chunkSize = Math.max(1, Math.ceil(text.length / 4));
    // The summary reply streams slowly enough for the E2E suite to observe the
    // ephemeral streaming bubble before the durable completion arrives.
    const delayMs = text.includes('创建。') ? 140 : 20;
    for (let offset = 0; offset < text.length; offset += chunkSize) {
      yield { type: 'text', delta: text.slice(offset, offset + chunkSize) };
      await sleep(delayMs);
    }
    yield { type: 'done', response: responseFor(plan) };
  }

  return {
    modelRef: 'fixture/mock-model',
    model: 'mock-model',
    async invoke(messages) {
      return responseFor(decide(messages));
    },
    stream(messages) {
      return streamImpl(messages);
    },
  };
}

function isProcessAlive(pid) {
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

function sweepLegacyHomes() {
  const base = tmpdir();
  for (const entry of readdirSync(base)) {
    if (!entry.startsWith('cra2-e2e-home-')) {
      continue;
    }
    const target = path.join(base, entry);
    const match = /^cra2-e2e-home-(\d+)-/.exec(entry);
    if (match?.[1] !== undefined) {
      if (isProcessAlive(Number(match[1]))) {
        continue;
      }
    } else {
      // Legacy random-suffix dir: only sweep when old enough to be orphaned.
      try {
        if (Date.now() - statSync(target).mtimeMs < 60 * 60 * 1000) {
          continue;
        }
      } catch {
        continue;
      }
    }
    removeFixtureRoot(target);
  }
}

sweepLegacyHomes();
const webDistDir = fileURLToPath(new URL('../packages/web/dist', import.meta.url));
const port = Number(process.env.CRA2_E2E_PORT ?? '43127');
const token = process.env.CRA2_E2E_TOKEN ?? 'e2e-token-123';

// Fake HTTP used only by provider model-directory lookups (GET /models);
// no outbound network is ever attempted.
async function fixtureFetch(input, init) {
  const url =
    typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
  const headers = new Headers(
    init?.headers ?? (input instanceof Request ? input.headers : undefined),
  );
  if (url.includes('fail.test')) {
    const authorization = headers.get('authorization') ?? '';
    const key = authorization.replace(/^Bearer\s+/i, '');
    return new Response(
      JSON.stringify({ error: { message: `Incorrect API key provided: ${key}` } }),
      { status: 401, headers: { 'content-type': 'application/json' } },
    );
  }
  if (url.endsWith('/models')) {
    return new Response(
      JSON.stringify({
        object: 'list',
        data: [
          { id: 'deepseek-flash', object: 'model' },
          { id: 'deepseek-v4-pro', object: 'model' },
          { id: 'deepseek-chat', object: 'model' },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  return new Response(JSON.stringify({ error: { message: `unexpected fetch: ${url}` } }), {
    status: 500,
    headers: { 'content-type': 'application/json' },
  });
}

const { server } = await runFixtureServer({
  configured: process.env.CRA2_E2E_HOME,
  start: async ({ root, home }) =>
    startServer({
      appHome: home,
      env: { HOME: root, USERPROFILE: root },
      token,
      port,
      webDistDir,
      fetch: fixtureFetch,
      llm: createFakeModel(),
      probe: async (resolved) => ({
        status: 'ok',
        detail: '',
        model: resolved.model,
        modelRef: resolved.modelRef,
      }),
      heartbeatMs: 15_000,
    }),
});

console.log(`[e2e] fixture server listening at ${server.url.replace(/token=.*/, 'token=***')}`);
