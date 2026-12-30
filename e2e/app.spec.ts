import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  expect,
  test,
  type Page,
  type Response as PlaywrightResponse,
  type Route,
} from '@playwright/test';
import { E2E_WORKSPACE_PREFIX } from './fixture-home.mjs';

const TOKEN = 'e2e-token-123';
const ONBOARDING_API_KEY = 'sk-e2e-test-key-123456';

const createdWorkspaces: string[] = [];

function makeWorkspaceTemp(label: string): string {
  // Embed the worker PID so globalTeardown/fixture startup sweeps orphaned
  // workspace dirs from crashed runs using the same rule as fixture homes.
  const dir = mkdtempSync(
    path.join(tmpdir(), `${E2E_WORKSPACE_PREFIX}${String(process.pid)}-${label}-`),
  );
  createdWorkspaces.push(dir);
  return dir;
}

/** Waits two animation frames so React commits state updates from a response before assertions. */
async function flushBrowserFrames(page: Page): Promise<void> {
  await page.evaluate(
    () =>
      new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          requestAnimationFrame(() => resolve());
        });
      }),
  );
}

async function waitForAppShell(page: Page): Promise<void> {
  await expect(
    page
      .getByTestId('onboarding')
      .or(page.getByTestId('empty-chat-page'))
      .or(page.getByTestId('chat-view')),
  ).toBeVisible();
}

/** Completes onboarding via the API when the shared fixture home is unconfigured. */
async function ensureConfigured(page: Page): Promise<void> {
  if (!(await page.getByTestId('onboarding').isVisible())) {
    return;
  }
  await page.evaluate(async (apiKey) => {
    const bootRes = await fetch('/api/bootstrap');
    if (!bootRes.ok) {
      throw new Error(`bootstrap failed: ${String(bootRes.status)}`);
    }
    const boot = (await bootRes.json()) as {
      presets: Array<{
        id: string;
        name: string;
        base_url: string;
        models: Array<{
          name: string;
          thinking?: { selected: string; levels: string[] };
          temperature?: number;
          context_window?: number;
          max_output_tokens?: number;
          supports_tools?: boolean;
          supports_vision?: boolean;
        }>;
      }>;
    };
    const preset = boot.presets.find((item) => item.id === 'deepseek') ?? boot.presets[0];
    if (preset === undefined || preset.models[0] === undefined) {
      throw new Error('no provider preset available for onboarding');
    }
    const models = preset.models.map((model) => ({
      name: model.name,
      ...(model.thinking !== undefined ? { thinking: model.thinking } : {}),
      ...(model.temperature !== undefined ? { temperature: model.temperature } : {}),
      ...(model.context_window !== undefined ? { context_window: model.context_window } : {}),
      ...(model.max_output_tokens !== undefined ? { max_output_tokens: model.max_output_tokens } : {}),
      ...(model.supports_tools !== undefined ? { supports_tools: model.supports_tools } : {}),
      ...(model.supports_vision !== undefined ? { supports_vision: model.supports_vision } : {}),
    }));
    const response = await fetch('/api/onboarding', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        provider: {
          preset_id: preset.id,
          name: preset.name,
          base_url: preset.base_url,
          models,
          api_key: apiKey,
        },
        default: `${preset.name}/${preset.models[0].name}`,
        api_key_storage: 'plain',
        permission_mode: 'ask',
      }),
    });
    if (!response.ok) {
      throw new Error(`onboarding failed: ${String(response.status)} ${await response.text()}`);
    }
  }, ONBOARDING_API_KEY);
  await page.reload();
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();
}

async function openConfiguredApp(page: Page): Promise<void> {
  await page.goto(`/?token=${TOKEN}`);
  await waitForAppShell(page);
  await ensureConfigured(page);
}

/** Clicks new-session and waits for the new session detail to load (not a stale chat view). */
async function clickNewSession(page: Page): Promise<string> {
  const detailPaths: string[] = [];
  const listener = (response: PlaywrightResponse): void => {
    if (response.request().method() !== 'GET') {
      return;
    }
    const pathname = new URL(response.url()).pathname;
    if (/^\/api\/sessions\/[^/]+$/.test(pathname)) {
      detailPaths.push(pathname);
    }
  };
  page.on('response', listener);
  try {
    const createdResponse = page.waitForResponse(
      (response) =>
        response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/sessions',
    );
    await page.getByTestId('new-session').click();
    const created = (await (await createdResponse).json()) as { session: { id: string } };
    const expectedDetailPath = `/api/sessions/${created.session.id}`;
    await expect.poll(() => detailPaths.includes(expectedDetailPath)).toBe(true);
    await expect(page.getByTestId('chat-view')).toBeVisible();
    return created.session.id;
  } finally {
    page.off('response', listener);
  }
}

async function createWorkspaceViaApi(page: Page, workspacePath: string): Promise<string> {
  return page.evaluate(async (workspaceDir) => {
    const response = await fetch('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspaceDir }),
    });
    if (!response.ok) {
      throw new Error(`create workspace failed: ${String(response.status)}`);
    }
    const created = (await response.json()) as { workspace: { id: string } };
    return created.workspace.id;
  }, workspacePath);
}

test.afterAll(() => {
  for (const dir of createdWorkspaces.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true, maxRetries: 15, retryDelay: 200 });
    } catch (error) {
      process.stderr.write(
        `[e2e cleanup] 未能清理 ${dir}：${error instanceof Error ? error.message : String(error)}\n`,
      );
    }
  }
});

test('critical path: onboarding → chat stream/tool/approval → diff → model switch → review → memory → settings', async ({
  page,
}) => {
  const workspace = makeWorkspaceTemp('ws');
  mkdirSync(path.join(workspace, 'src'), { recursive: true });
  writeFileSync(path.join(workspace, 'buggy.py'), 'def divide(a, b):\n    return a / b\n');
  writeFileSync(path.join(workspace, 'src', 'nested.py'), 'def nested():\n    return 1\n');
  writeFileSync(
    path.join(workspace, 'longfile.py'),
    Array.from({ length: 80 }, (_, index) => `line ${String(index + 1)}`).join('\n') + '\n',
  );
  writeFileSync(
    path.join(workspace, 'bigfile.py'),
    Array.from({ length: 2100 }, (_, index) => `line ${String(index + 1)}`).join('\n') + '\n',
  );
  writeFileSync(path.join(workspace, '.env'), 'DEMO_SETTING=not-a-real-secret\n');
  const pageErrors: string[] = [];
  const consoleErrors: string[] = [];
  const expectedResourceErrors: string[] = [];
  const expectedFailedResponses: string[] = [];
  const unexpectedFailedResponses: string[] = [];
  const dialogs: string[] = [];
  page.on('pageerror', (error) => pageErrors.push(String(error)));
  page.on('response', (response) => {
    if (response.status() < 400) {
      return;
    }
    const url = new URL(response.url());
    const pathParam = url.searchParams.get('path') ?? '';
    const label =
      response.status() === 502 && url.pathname === '/api/config/provider-models'
        ? 'provider-models 502'
        : response.status() === 404 && url.pathname === '/api/files/content' && pathParam === 'missing-file.py'
          ? 'missing-file 404'
          : response.status() === 403 && url.pathname === '/api/files/content' && pathParam === '.env'
            ? 'credential-file 403'
            : null;
    if (label === null) {
      unexpectedFailedResponses.push(`${String(response.status())} ${url.pathname}?path=${pathParam}`);
    } else {
      expectedFailedResponses.push(label);
    }
  });
  page.on('console', (message) => {
    if (message.type() === 'error') {
      const text = message.text();
      // Intentional negative checks: provider-directory 502, missing-file 404
      // and credential-path 403. Chrome logs them as resource errors while the
      // UI renders the readable API envelope.
      if (/^Failed to load resource: the server responded with a status of (502 \(Bad Gateway\)|404 \(Not Found\)|403 \(Forbidden\))$/.test(text)) {
        expectedResourceErrors.push(text);
      } else {
        consoleErrors.push(text);
      }
    }
  });
  page.on('dialog', (dialog) => {
    dialogs.push(dialog.message());
    void dialog.dismiss();
  });

  await page.goto(`/?token=${TOKEN}`);
  await waitForAppShell(page);

  // --- Onboarding wizard (only on a fresh fixture home) ---
  if (await page.getByTestId('onboarding').isVisible()) {
    await expect(page.getByTestId('onboarding-preset')).toHaveValue('deepseek');
    await expect(page.getByTestId('onboarding-preset-preview')).toContainText('deepseek-flash');
    await expect(page.getByTestId('onboarding-preset-preview')).toContainText('1.05M tokens');
    await page.getByTestId('onboarding-next').click();

    await page.getByTestId('onboarding-key').fill(ONBOARDING_API_KEY);
    await page.getByLabel(/明文保存在 models\.json/).check();
    await page.getByTestId('onboarding-next').click();

    await expect(page.getByTestId('onboarding-model')).toHaveValue('deepseek-flash');
    await expect(page.getByTestId('onboarding-model-meta')).toContainText('1.05M tokens');
    await expect(page.getByTestId('onboarding-model-meta')).toContainText('工具调用');
    await page.getByTestId('onboarding-next').click();

    await page.getByTestId('onboarding-test').click();
    await expect(page.getByTestId('probe-result')).toContainText('连通性测试通过');
    await page.getByTestId('onboarding-finish').click();
  }
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();

  // --- Add workspace & create session ---
  await page.getByLabel('工作区目录路径').fill(workspace);
  await page.getByRole('button', { name: '添加工作区' }).click();
  await expect(page.getByLabel('当前工作区')).not.toHaveValue('');
  const workspaceId = await page.getByLabel('当前工作区').inputValue();
  expect(workspaceId).not.toBe('');
  await clickNewSession(page);
  await expect(page.getByLabel('模型选择')).toHaveValue('DeepSeek/deepseek-flash');
  await expect(page.getByLabel('权限模式')).toHaveValue('ask');

  // --- Send message → tool approval → write file → diff ---
  await page.getByLabel('消息输入').fill('请创建 hello.txt 并写入内容');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-user').first()).toContainText('请创建 hello.txt');

  const modal = page.getByTestId('approval-modal');
  await expect(modal).toBeVisible();
  await expect(modal).toContainText('写入文件');
  await expect(modal).toContainText('创建示例文件');
  await expect(modal).toContainText('hello from e2e');
  await page.getByTestId('approval-allow').click();
  await expect(modal).toHaveCount(0);

  await expect(page.getByTestId('message-assistant').last()).toContainText('已完成写入。');
  const toolCard = page.getByTestId('tool-card').first();
  await expect(toolCard).toContainText('写入文件');
  await expect(toolCard).toContainText('成功');
  expect(existsSync(path.join(workspace, 'hello.txt'))).toBe(true);
  expect(readFileSync(path.join(workspace, 'hello.txt'), 'utf8')).toBe('hello from e2e\n');

  const rightPanel = page.getByTestId('right-panel');
  await expect(rightPanel).toContainText('变更与回滚');
  await expect(rightPanel).toContainText('hello.txt');
  await rightPanel.locator('summary', { hasText: 'hello.txt' }).click();
  await expect(rightPanel.locator('.change-item .diff-preview').first()).toContainText('+hello from e2e');
  await expect(rightPanel).toContainText('模型调用');
  await expect(rightPanel).toContainText('缓存命中');

  // --- Model switch keeps history ---
  await page.getByLabel('模型选择').selectOption('DeepSeek/deepseek-v4-pro');
  await expect(page.getByLabel('模型选择')).toHaveValue('DeepSeek/deepseek-v4-pro');
  await expect(page.getByRole('status').first()).toContainText('已切换模型');
  await expect(page.getByTestId('message-user').first()).toContainText('请创建 hello.txt');

  await page.getByLabel('消息输入').fill('总结已完成的工作');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-user').last()).toContainText('总结已完成的工作');
  // Ephemeral streaming bubble appears before the durable assistant message.
  await expect(page.getByTestId('message-streaming')).toBeVisible();
  await expect(page.getByTestId('message-streaming')).toHaveAttribute('aria-live', 'polite');
  await expect(page.getByTestId('message-streaming')).toHaveAttribute('role', 'status');
  await expect(page.getByTestId('message-assistant').last()).toContainText('已完成 hello.txt 的创建。');
  await expect(page.getByTestId('message-streaming')).toHaveCount(0);

  // --- Sanitized Markdown rendering (no XSS) ---
  await page.getByLabel('消息输入').fill('xss-test');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('安全测试');
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();
  expect(dialogs).toEqual([]);
  await expect(page.locator('img')).toHaveCount(0);

  // --- Local syntax highlighting in fenced code blocks ---
  await page.getByLabel('消息输入').fill('highlight-test');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('高亮测试');
  await expect(page.getByTestId('message-streaming')).toHaveCount(0);
  const highlightMessage = page.getByTestId('message-assistant').last();
  const highlightedBlock = highlightMessage.locator('code.code-block-code[data-lang="ts"]');
  await expect(highlightedBlock).toHaveCount(1);
  await expect(highlightedBlock).toHaveClass(/language-ts/);
  await expect(highlightedBlock.locator('.hljs-keyword').first()).toHaveText('const');
  await expect(highlightedBlock.locator('.hljs-number')).toContainText('42');
  await expect(highlightedBlock.locator('.hljs-comment')).toContainText('注释');
  await expect(highlightedBlock.locator('.code-line-no')).toHaveCount(2);
  const plainBlock = highlightMessage.locator('code.code-block-code[data-lang="unknownlang"]');
  await expect(plainBlock).toHaveCount(1);
  await expect(plainBlock.locator('.hljs-keyword')).toHaveCount(0);
  await expect(plainBlock.locator('.code-line-no')).toHaveCount(1);
  await expect(plainBlock).toContainText('<script>window.__xss = 4</script>');
  expect(await page.evaluate(() => (window as unknown as { __xss?: unknown }).__xss)).toBeUndefined();

  // --- Export download ---
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByRole('link', { name: '导出 MD' }).click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/\.md$/);

  // --- Clickable file links from chat inline code ---
  await page.getByLabel('消息输入').fill('file-link-test');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('文件链接测试');
  await expect(page.getByTestId('message-streaming')).toHaveCount(0);
  const linkMessage = page.getByTestId('message-assistant').last();
  const chatFileLinks = linkMessage.getByTestId('file-link');
  await expect(chatFileLinks).toHaveCount(8);
  for (const plain of ['not-a-path', 'console.log', 'Math.max']) {
    await expect(linkMessage.locator('code', { hasText: plain })).toHaveCount(1);
    await expect(linkMessage.getByTestId('file-link').filter({ hasText: plain })).toHaveCount(0);
  }
  await expect(chatFileLinks.nth(0)).toHaveAttribute('data-file-path', 'longfile.py');
  await expect(chatFileLinks.nth(0)).toHaveAttribute('data-line', '60');
  await expect(chatFileLinks.nth(0)).toHaveAttribute('data-end-line', '62');
  await expect(chatFileLinks.nth(0)).toHaveAttribute('aria-label', '在文件页打开 longfile.py 第 60-62 行');
  await chatFileLinks.nth(0).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('longfile.py');
  const linkedFileContent = page.getByTestId('file-content');
  await expect(linkedFileContent).toContainText('line 60');
  await expect(linkedFileContent.locator('.file-line-highlight')).toHaveCount(3);
  await expect(linkedFileContent.locator('.file-line-highlight[data-line-number="60"]')).toContainText('line 60');
  await expect(linkedFileContent.locator('.file-line-highlight[data-line-number="60"]')).toBeInViewport();

  await page.getByRole('button', { name: '对话', exact: true }).click();
  const reloadedLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(reloadedLinkMessage).toBeVisible();
  await reloadedLinkMessage.getByTestId('file-link').filter({ hasText: 'buggy.py:2' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('buggy.py');
  const singleLineContent = page.getByTestId('file-content');
  await expect(singleLineContent).toContainText('return a / b');
  await expect(singleLineContent.locator('.file-line-highlight')).toHaveCount(1);
  await expect(singleLineContent.locator('.file-line-highlight[data-line-number="2"]')).toContainText('return a / b');

  await page.getByRole('button', { name: '对话', exact: true }).click();
  const bigFileLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(bigFileLinkMessage).toBeVisible();
  await bigFileLinkMessage.getByTestId('file-link').filter({ hasText: 'bigfile.py:2050-2052' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('bigfile.py');
  const bigFileContent = page.getByTestId('file-content');
  await expect(bigFileContent).toContainText('显示 2050-2100 行');
  await expect(bigFileContent.locator('.file-line-highlight')).toHaveCount(3);
  await expect(bigFileContent.locator('.file-line-highlight[data-line-number="2050"]')).toContainText('line 2050');
  await expect(bigFileContent.locator('.file-line-highlight[data-line-number="2052"]')).toContainText('line 2052');

  // A range clipped by the loaded page window shows a readable notice.
  await page.getByRole('button', { name: '对话', exact: true }).click();
  const clippedLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(clippedLinkMessage).toBeVisible();
  await clippedLinkMessage.getByRole('button', { name: '在文件页打开 bigfile.py 第 1900-2100 行' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('bigfile.py');
  const clippedFileContent = page.getByTestId('file-content');
  await expect(clippedFileContent.getByTestId('file-notice')).toContainText('超出当前加载窗口');
  await expect(clippedFileContent.getByTestId('file-notice')).toContainText('已高亮到第 2000 行');
  await expect(clippedFileContent.locator('.file-line-highlight')).toHaveCount(101);
  await expect(clippedFileContent.locator('.file-line-highlight[data-line-number="1900"]')).toBeVisible();

  // A line past EOF shows a notice and highlights nothing.
  await page.getByRole('button', { name: '对话', exact: true }).click();
  const eofLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(eofLinkMessage).toBeVisible();
  await eofLinkMessage.getByRole('button', { name: '在文件页打开 longfile.py 第 999 行' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('longfile.py');
  const eofFileContent = page.getByTestId('file-content');
  await expect(eofFileContent.getByTestId('file-notice')).toContainText('目标行 999 超出文件范围（共 80 行）');
  await expect(eofFileContent.locator('.file-line-highlight')).toHaveCount(0);

  // A path without a line number loads the file without highlight or notice.
  await page.getByRole('button', { name: '对话', exact: true }).click();
  const plainPathMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(plainPathMessage).toBeVisible();
  await plainPathMessage.getByRole('button', { name: '在文件页打开 buggy.py', exact: true }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('buggy.py');
  const plainPathContent = page.getByTestId('file-content');
  await expect(plainPathContent).toContainText('def divide(a, b):');
  await expect(plainPathContent.locator('.file-line-highlight')).toHaveCount(0);
  await expect(page.getByTestId('file-notice')).toHaveCount(0);

  await page.getByRole('button', { name: '对话', exact: true }).click();
  const missingLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(missingLinkMessage).toBeVisible();
  await missingLinkMessage.getByTestId('file-link').filter({ hasText: 'missing-file.py:3' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByTestId('file-error')).toContainText('文件不存在：missing-file.py');
  await expect(page.getByTestId('file-content')).toHaveCount(0);

  await page.getByRole('button', { name: '对话', exact: true }).click();
  const credentialLinkMessage = page.getByTestId('message-assistant').filter({ hasText: '文件链接测试' }).last();
  await expect(credentialLinkMessage).toBeVisible();
  await credentialLinkMessage.getByTestId('file-link').filter({ hasText: '.env:1' }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByTestId('file-error')).toContainText('凭证类路径不能在文件面板直接读取');

  // --- Review page ---
  await page.getByRole('button', { name: '代码审查', exact: true }).click();
  await expect(page.getByTestId('review-page')).toBeVisible();
  await page.getByLabel('审查工作区').selectOption(workspaceId);
  await expect(page.getByLabel('审查工作区')).toHaveValue(workspaceId);
  await expect(page.getByTestId('review-allow-exec')).not.toBeChecked();
  await page.getByLabel('审查路径').fill('buggy.py');
  await page.getByTestId('review-run').click();
  const reviewResult = page.getByTestId('review-result');
  await expect(reviewResult).toBeVisible();
  await expect(reviewResult).toContainText('发现 1 个严重问题');
  await expect(page.getByTestId('finding').first()).toContainText('可能除以零');
  await expect(page.getByTestId('finding').first()).toContainText('严重');
  await page.getByRole('button', { name: '查看 Markdown' }).click();
  await expect(page.locator('.report-preview')).toContainText('# 代码审查报告');
  await page.getByRole('button', { name: '查看 JSON' }).click();
  await expect(page.locator('.report-preview')).toContainText('"severity": "严重"');
  // Empty path list in paths mode reviews the whole workspace (project kind).
  await page.getByLabel('审查路径').fill('');
  await page.getByTestId('review-run').click();
  await expect(reviewResult).toContainText('kind: project');
  await expect(reviewResult).toContainText('发现 1 个严重问题');
  const latestReview = await page.evaluate(async () => {
    const response = await fetch('/api/reviews');
    const data = (await response.json()) as {
      reviews: Array<{ target: { kind: string; root: string } }>;
    };
    return data.reviews.at(-1);
  });
  expect(latestReview?.target.kind).toBe('project');
  expect(latestReview?.target.root.toLowerCase()).toBe(realpathSync(workspace).toLowerCase());
  // Clicking a finding location opens the matching workspace file and highlights the range.
  await page.getByTestId('finding').first().getByTestId('file-link').click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('buggy.py');
  const reviewFileContent = page.getByTestId('file-content');
  await expect(reviewFileContent).toContainText('def divide(a, b):');
  await expect(reviewFileContent.locator('.file-line-highlight')).toHaveCount(2);
  await expect(reviewFileContent.locator('.file-line-highlight[data-line-number="1"]')).toBeVisible();
  await expect(reviewFileContent.locator('.file-line-highlight[data-line-number="2"]')).toBeVisible();

  // A review rooted at a subdirectory creates a separate workspace record; its
  // findings must still resolve after the workspace list refresh.
  await page.getByRole('button', { name: '代码审查', exact: true }).click();
  await expect(page.getByTestId('review-page')).toBeVisible();
  await page.getByLabel('审查路径').fill('src/nested.py');
  await page.getByTestId('review-run').click();
  await expect(page.getByTestId('review-result')).toBeVisible();
  await expect(page.getByTestId('review-result')).toContainText('nested.py');
  const nestedFinding = page.getByTestId('finding').first();
  await expect(nestedFinding).toContainText('嵌套文件除零风险');
  await expect(nestedFinding.getByTestId('file-link')).toHaveAttribute('data-file-path', 'nested.py');
  await expect(nestedFinding.getByTestId('file-link')).toHaveAttribute('data-line', '1');
  await nestedFinding.getByTestId('file-link').click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件路径')).toHaveValue('nested.py');
  const nestedFileContent = page.getByTestId('file-content');
  await expect(nestedFileContent).toContainText('def nested():');
  await expect(nestedFileContent.locator('.file-line-highlight')).toHaveCount(1);
  await expect(nestedFileContent.locator('.file-line-highlight[data-line-number="1"]')).toContainText('def nested():');

  // --- Memory page ---
  await page.evaluate(async (projectId) => {
    const seeds = [
      {
        kind: 'semantic',
        scope: 'project',
        projectId,
        content: 'E2E 项目记忆：使用 vitest 测试',
        evidence: ['端到端测试预置'],
      },
      {
        kind: 'semantic',
        scope: 'user',
        content: 'E2E 使用 pnpm 管理依赖',
        evidence: ['端到端测试预置'],
      },
    ];
    for (const seed of seeds) {
      const response = await fetch('/api/memory', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(seed),
      });
      if (!response.ok) {
        throw new Error(`seed memory failed: ${String(response.status)}`);
      }
    }
  }, workspaceId);
  await page.getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByTestId('memory-page')).toBeVisible();
  await page.getByLabel('项目工作区（筛选）').selectOption(workspaceId);
  await expect(page.getByLabel('项目工作区（筛选）')).toHaveValue(workspaceId);
  await expect(page.getByTestId('memory-card')).toHaveCount(2);
  await expect(page.getByTestId('memory-page')).toContainText('E2E 项目记忆：使用 vitest 测试');
  await expect(page.getByTestId('memory-page')).toContainText('E2E 使用 pnpm 管理依赖');
  await page.getByLabel('新记忆内容').fill('E2E 偏好简洁输出');
  await page.getByLabel('新记忆证据').fill('端到端测试');
  await page.getByRole('button', { name: '写入记忆' }).click();
  await expect(page.getByTestId('memory-card')).toHaveCount(3);
  await expect(page.getByTestId('memory-page')).toContainText('E2E 偏好简洁输出');
  // Clearing the workspace filter keeps the anti-leak rule: only user memories.
  await page.getByLabel('项目工作区（筛选）').selectOption('');
  await expect(page.getByTestId('memory-card')).toHaveCount(2);
  await expect(page.getByTestId('memory-page')).toContainText('E2E 使用 pnpm 管理依赖');
  await expect(page.getByTestId('memory-page')).not.toContainText('E2E 项目记忆：使用 vitest 测试');
  await page.getByLabel('项目工作区（筛选）').selectOption(workspaceId);
  await expect(page.getByTestId('memory-card')).toHaveCount(3);
  await page.getByLabel('搜索记忆').fill('pnpm');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await expect(page.getByTestId('memory-search-result')).toContainText('命中 1 条');

  // --- Settings page ---
  await page.getByRole('button', { name: '设置', exact: true }).click();
  await expect(page.getByTestId('settings-page')).toBeVisible();
  await expect(page.getByTestId('settings-page')).toContainText('API Key：已配置');
  await expect(page.getByTestId('settings-page')).not.toContainText('sk-e2e-test-key-123456');
  await expect(page.getByTestId('preset-library')).toBeVisible();
  await expect(page.getByTestId('preset-card-openrouter')).toContainText('OpenRouter');
  await expect(page.getByTestId('provider-card-DeepSeek')).toContainText('上下文窗口');
  await expect(page.getByTestId('provider-card-DeepSeek')).toContainText('1.05M tokens');
  await page.getByTestId('preset-card-openrouter').getByRole('button', { name: '使用预设' }).click();
  await expect(page.getByTestId('provider-card-OpenRouter')).toBeVisible();
  await expect(page.getByTestId('provider-card-OpenRouter')).toContainText('模型清单与参数（9）');
  // Draft a general-settings change before saving models; saving one section
  // must not discard unsaved drafts from the other.
  await page.getByLabel('默认权限模式').selectOption('auto');
  await page.getByLabel('命令超时').fill('30000');
  await page.getByRole('button', { name: '保存模型配置' }).click();
  await expect(page.getByText('模型配置已保存')).toBeVisible();
  await expect(page.getByLabel('默认权限模式')).toHaveValue('auto');
  await expect(page.getByLabel('命令超时')).toHaveValue('30000');
  const savedModels = await page.evaluate(async () => {
    const response = await fetch('/api/config');
    const data = (await response.json()) as {
      models: {
        providers: Array<{
          name: string;
          has_api_key: boolean;
          models: Array<string | { name: string; context_window?: number; max_output_tokens?: number }>;
        }>;
      };
    };
    return data.models.providers;
  });
  const deepseek = savedModels.find((provider) => provider.name === 'DeepSeek');
  const openrouter = savedModels.find((provider) => provider.name === 'OpenRouter');
  expect(deepseek?.has_api_key).toBe(true);
  expect(openrouter?.models).toHaveLength(9);
  expect(openrouter?.models[0]).toMatchObject({
    name: 'openai/gpt-6-astra',
    context_window: 1_050_000,
    max_output_tokens: 128_000,
  });

  // --- Provider model directory refresh (merge missing only, undo, string shorthand) ---
  const deepseekCard = page.getByTestId('provider-card-DeepSeek');
  await expect(deepseekCard).toContainText('模型清单与参数（2）');
  await page.getByTestId('refresh-models-DeepSeek').click();
  await expect(page.getByTestId('refresh-panel-DeepSeek')).toContainText('deepseek-chat');
  await page.getByTestId('refresh-apply-DeepSeek').click();
  await expect(deepseekCard).toContainText('模型清单与参数（3）');
  await expect(page.getByTestId('refresh-panel-DeepSeek')).toContainText('已加入 1 个新模型');
  await page.getByTestId('refresh-undo-DeepSeek').click();
  await expect(deepseekCard).toContainText('模型清单与参数（2）');
  await page.getByTestId('refresh-models-DeepSeek').click();
  await expect(page.getByTestId('refresh-panel-DeepSeek')).toContainText('deepseek-chat');
  await page.getByTestId('refresh-apply-DeepSeek').click();
  await page.getByRole('button', { name: '保存模型配置' }).click();
  await expect(page.getByText('模型配置已保存')).toBeVisible();
  const modelsAfterRefresh = await page.evaluate(async () => {
    const response = await fetch('/api/config');
    const data = (await response.json()) as {
      models: {
        providers: Array<{
          name: string;
          models: Array<
            | string
            | {
                name: string;
                context_window?: number;
                max_output_tokens?: number;
                thinking?: { selected: string };
              }
          >;
        }>;
      };
    };
    return data.models.providers;
  });
  const refreshedDeepseek = modelsAfterRefresh.find((provider) => provider.name === 'DeepSeek');
  expect(refreshedDeepseek?.models).toHaveLength(3);
  // Existing entries keep their parameters; the new model is a string shorthand.
  expect(refreshedDeepseek?.models[0]).toMatchObject({
    name: 'deepseek-flash',
    context_window: 1_048_576,
    max_output_tokens: 393_216,
  });
  expect(refreshedDeepseek?.models[1]).toMatchObject({ name: 'deepseek-v4-pro' });
  expect(refreshedDeepseek?.models[2]).toBe('deepseek-chat');

  // Upstream failure surfaces a readable, key-masked error.
  await page.getByLabel('新供应商名称').fill('FailProvider');
  await page.getByLabel('新供应商 Base URL').fill('https://fail.test/v1');
  await page.getByLabel('新供应商模型名称').fill('fail-model');
  await page.getByRole('button', { name: '添加供应商' }).click();
  await page.getByLabel('FailProvider API Key').fill('sk-e2e-fail-key-9999');
  await page.getByRole('button', { name: '保存模型配置' }).click();
  await expect(page.getByText('模型配置已保存')).toBeVisible();
  await page.getByTestId('refresh-models-FailProvider').click();
  await expect(page.locator('.alert.error')).toContainText('认证失败');
  await expect(page.locator('.alert.error')).not.toContainText('sk-e2e-fail-key-9999');

  await page.getByTestId('settings-save').click();
  await expect(page.getByText('设置已保存')).toBeVisible();
  const config = await page.evaluate(async () => {
    const response = await fetch('/api/config');
    return (await response.json()) as {
      settings: { permissionMode: string; command: { timeoutMs: number } };
      models: { providers: Array<{ api_key_masked?: string }> };
    };
  });
  expect(config.settings.permissionMode).toBe('auto');
  expect(config.settings.command.timeoutMs).toBe(30000);
  expect(JSON.stringify(config)).not.toContain('sk-e2e-test-key-123456');
  expect(JSON.stringify(config)).not.toContain('sk-e2e-fail-key-9999');

  // --- Files & Help pages ---
  await page.getByRole('button', { name: '文件浏览', exact: true }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await page.getByLabel('文件工作区').selectOption(workspaceId);
  await expect(page.getByLabel('文件工作区')).toHaveValue(workspaceId);
  await page.getByRole('button', { name: '加载目录', exact: true }).click();
  await expect(page.getByTestId('file-tree')).toContainText('hello.txt');
  await page.getByRole('button', { name: 'hello.txt', exact: true }).click();
  await expect(page.getByTestId('file-content')).toContainText('hello from e2e');

  await page.getByRole('button', { name: '帮助', exact: true }).click();
  await expect(page.getByTestId('help-page')).toBeVisible();
  await expect(page.getByTestId('help-page')).toContainText('权限模式');

  expect(pageErrors).toEqual([]);
  expect(consoleErrors).toEqual([]);
  expect(expectedResourceErrors).toHaveLength(3);
  expect(unexpectedFailedResponses).toEqual([]);
  expect([...expectedFailedResponses].sort()).toEqual([
    'credential-file 403',
    'missing-file 404',
    'provider-models 502',
  ]);
});

test('tool output artifacts can be previewed and downloaded without leaking server paths', async ({
  page,
}) => {
  const workspace = makeWorkspaceTemp('artifact-ws');
  const lines = Array.from(
    { length: 1600 },
    (_, index) => `big line ${String(index + 1).padStart(4, '0')} ${'x'.repeat(40)}`,
  );
  writeFileSync(path.join(workspace, 'big-output.txt'), `${lines.join('\n')}\n`);

  await openConfiguredApp(page);
  const workspaceId = await createWorkspaceViaApi(page, workspace);

  await page.reload();
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();
  await page.getByLabel('当前工作区').selectOption(workspaceId);
  await expect(page.getByLabel('当前工作区')).toHaveValue(workspaceId);
  await clickNewSession(page);

  await page.getByLabel('消息输入').fill('large-output-test');
  await page.getByTestId('send-button').click();
  await expect(page.getByTestId('message-assistant').last()).toContainText('大文件读取完成。');

  const toolCard = page.getByTestId('tool-card').last();
  await expect(toolCard).toContainText('读取文件');
  await expect(toolCard).toContainText('成功');
  const previewButton = toolCard.getByTestId('tool-artifact-preview');
  const downloadButton = toolCard.getByTestId('tool-artifact-download');
  await expect(previewButton).toBeVisible();
  await expect(downloadButton).toBeVisible();

  // No server filesystem path may appear anywhere on the page.
  const pageText = await page.locator('body').innerText();
  const pageHtml = await page.content();
  expect(pageText).not.toContain('cra2-e2e-home-');
  expect(pageHtml).not.toContain('cra2-e2e-home-');
  expect(pageHtml).not.toMatch(/[\\/]artifacts[\\/](sess_|call_)/);

  // Preview modal: loading → truncated preview, focusable close, Escape closes and restores focus.
  await previewButton.click();
  const dialog = page.getByTestId('tool-output-dialog');
  await expect(dialog).toBeVisible();
  await expect(dialog).toHaveAttribute('role', 'dialog');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  await expect(page.getByTestId('tool-output-close')).toBeFocused();
  const previewContent = page.getByTestId('tool-output-content');
  await expect(previewContent).toBeVisible();
  await expect(previewContent).toContainText('big-output.txt');
  await expect(previewContent).toContainText('big line 0001');
  await expect(page.getByTestId('tool-output-truncated')).toContainText('仅预览前 50000 字符');
  await expect(dialog).not.toContainText('cra2-e2e-home-');

  // Tab trap: focus cycles between the download and close buttons inside the dialog.
  const focusInsideOutputDialog = async (): Promise<boolean> =>
    page.evaluate(() => {
      const element = document.querySelector('[data-testid="tool-output-dialog"]');
      return (
        element !== null &&
        document.activeElement !== null &&
        element.contains(document.activeElement)
      );
    });
  await expect.poll(focusInsideOutputDialog).toBe(true);
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('tool-output-download')).toBeFocused();
  await expect.poll(focusInsideOutputDialog).toBe(true);
  await page.keyboard.press('Tab');
  await expect(page.getByTestId('tool-output-close')).toBeFocused();
  await expect.poll(focusInsideOutputDialog).toBe(true);
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('tool-output-download')).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(page.getByTestId('tool-output-close')).toBeFocused();
  await expect.poll(focusInsideOutputDialog).toBe(true);

  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);
  await expect(previewButton).toBeFocused();

  // Download through the authenticated endpoint (blob download named <toolCallId>.txt).
  await previewButton.click();
  await expect(dialog).toBeVisible();
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.getByTestId('tool-output-download').click(),
  ]);
  expect(download.suggestedFilename()).toMatch(/^call_read_\d+\.txt$/);
  const downloadPath = await download.path();
  expect(downloadPath).not.toBeNull();
  const downloaded = readFileSync(downloadPath, 'utf8');
  expect(downloaded.length).toBeGreaterThan(64 * 1024);
  expect(downloaded).toContain('big-output.txt');
  expect(downloaded).toContain('big line 0001');
  expect(downloaded).toContain('还有更多内容');
  await page.getByTestId('tool-output-close').click();
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);

  // Card-level download button downloads the same artifact.
  const [cardDownload] = await Promise.all([
    page.waitForEvent('download'),
    downloadButton.click(),
  ]);
  expect(cardDownload.suggestedFilename()).toMatch(/^call_read_\d+\.txt$/);
  const cardDownloadPath = await cardDownload.path();
  expect(cardDownloadPath).not.toBeNull();
  expect(readFileSync(cardDownloadPath, 'utf8')).toContain('big-output.txt');

  // A failed download in the modal shows a readable error and re-enables the button.
  const artifactRoute = /\/api\/sessions\/[^/]+\/artifacts\/[^/]+$/;
  let downloadFailureRequests = 0;
  const downloadFailHandler = async (route: Route): Promise<void> => {
    downloadFailureRequests += 1;
    if (downloadFailureRequests === 2) {
      await route.fulfill({
        status: 413,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'artifact_too_large', message: '完整输出超过预览/下载上限（2 MiB）' },
        }),
      });
      return;
    }
    await route.continue();
  };
  await page.route(artifactRoute, downloadFailHandler);
  await previewButton.click();
  await expect(page.getByTestId('tool-output-content')).toBeVisible();
  await page.getByTestId('tool-output-download').click();
  await expect(page.getByTestId('tool-output-download-error')).toContainText(
    '完整输出超过预览/下载上限（2 MiB）',
  );
  await expect(page.getByTestId('tool-output-download')).toBeEnabled();
  await expect(page.getByTestId('tool-output-download')).toHaveText('下载');
  await page.unroute(artifactRoute, downloadFailHandler);
  await page.getByTestId('tool-output-close').click();
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);

  // Escape keeps working after state transitions drop focus from a control:
  // retry (loading removes the focused retry button) and download-in-progress
  // (the download button is disabled while the request is in flight).
  let artifactRequests = 0;
  const errorHandler = async (route: Route): Promise<void> => {
    artifactRequests += 1;
    if (artifactRequests === 1) {
      await route.fulfill({
        status: 404,
        contentType: 'application/json',
        body: JSON.stringify({
          error: { code: 'artifact_not_found', message: '完整输出不存在或已不可用' },
        }),
      });
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 400));
    await route.continue();
  };
  await page.route(artifactRoute, errorHandler);
  await previewButton.click();
  await expect(page.getByTestId('tool-output-error')).toContainText('完整输出不存在或已不可用');
  const retryResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      /\/api\/sessions\/[^/]+\/artifacts\/[^/]+$/.test(new URL(response.url()).pathname),
  );
  await page.getByTestId('tool-output-retry').click();
  await expect(page.getByTestId('tool-output-loading')).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);
  await retryResponse;
  await page.unroute(artifactRoute, errorHandler);

  const slowHandler = async (route: Route): Promise<void> => {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    await route.continue();
  };
  await page.route(artifactRoute, slowHandler);
  await previewButton.click();
  await expect(page.getByTestId('tool-output-content')).toBeVisible();
  const pendingDownload = page.waitForEvent('download');
  await page.getByTestId('tool-output-download').click();
  await expect(page.getByTestId('tool-output-download')).toContainText('下载中…');
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);
  const secondDownload = await pendingDownload;
  expect(secondDownload.suggestedFilename()).toMatch(/^call_read_\d+\.txt$/);
  await page.unroute(artifactRoute, slowHandler);
});

test('denying an approval reports the reason back to the model without writing files', async ({
  page,
}) => {
  const workspace = makeWorkspaceTemp('deny-ws');
  const target = path.join(workspace, 'hello.txt');
  if (existsSync(target)) {
    rmSync(target);
  }
  await openConfiguredApp(page);
  const workspaceId = await createWorkspaceViaApi(page, workspace);
  await page.reload();
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();
  await page.getByLabel('当前工作区').selectOption(workspaceId);
  await expect(page.getByLabel('当前工作区')).toHaveValue(workspaceId);

  await clickNewSession(page);
  // Switch this session to ask to force a per-write approval.
  page.once('dialog', (dialog) => {
    void dialog.accept();
  });
  await page.getByLabel('权限模式').selectOption('ask');
  await expect(page.getByLabel('权限模式')).toHaveValue('ask');

  await page.getByLabel('消息输入').fill('请创建 hello.txt 并写入内容');
  await page.getByTestId('send-button').click();
  const modal = page.getByTestId('approval-modal');
  await expect(modal).toBeVisible();
  await page.getByLabel('拒绝原因（可选，会返回给模型）').fill('不要写入该文件');
  await page.getByTestId('approval-deny').click();
  await expect(modal).toHaveCount(0);

  await expect(page.getByTestId('message-assistant').last()).toContainText('好的，已取消写入。');
  expect(existsSync(target)).toBe(false);
  const toolCard = page.getByTestId('tool-card').first();
  await expect(toolCard).toContainText('失败');
  await toolCard.locator('summary').click();
  await expect(toolCard).toContainText('审批被拒绝：不要写入该文件');
});

test('CSP headers and no inline scripts', async ({ page }) => {
  const response = await page.goto(`/?token=${TOKEN}`);
  expect(response).not.toBeNull();
  const headers = response?.headers() ?? {};
  const csp = headers['content-security-policy'] ?? '';
  expect(csp).toContain("default-src 'self'");
  expect(csp).toContain("script-src 'self'");
  expect(csp).toContain("object-src 'none'");
  expect(headers['x-content-type-options']).toBe('nosniff');
  expect(headers['x-frame-options']).toBe('DENY');
  expect(await page.locator('script:not([src])').count()).toBe(0);
});

test('file links show a readable prompt when no workspace is available', async ({ page }) => {
  const sessionId = 'file-link-demo-session';
  const now = '2026-12-30T00:00:00.000Z';
  const session = {
    id: sessionId,
    workspaceId: 'virtual-workspace',
    title: '文件链接演示',
    modelRef: 'Fixture/demo',
    permissionMode: 'auto',
    status: 'idle',
    createdAt: now,
    updatedAt: now,
    archived: false,
    contextEpoch: 0,
  };
  const detail = {
    session,
    workspace: {
      id: 'virtual-workspace',
      path: '/virtual/workspace',
      pathReal: '/virtual/workspace',
      name: 'virtual',
      createdAt: now,
    },
    messages: [
      {
        id: 'msg-link',
        sessionId,
        seq: 1,
        role: 'assistant',
        kind: 'assistant',
        content: '请查看 `a.py:1`。',
        internal: false,
        epoch: 0,
        createdAt: now,
      },
    ],
    turns: [],
    runs: [],
    usage: {},
    callUsage: [],
    snapshots: [],
    pendingApprovals: [],
    reviews: [],
    changes: [],
    maxContextTokens: 100000,
  };
  const bootstrap = {
    needsOnboarding: false,
    config: {
      settings: {
        permissionMode: 'auto',
        rounds: { default: 10, limit: 50 },
        memory: { enabled: true },
        compaction: { threshold: 0.8 },
        command: { timeoutMs: 120000 },
      },
      models: null,
      needs_onboarding: false,
      data_dir: '/virtual/cra2',
      config_errors: [],
    },
    presets: [],
    workspaces: [],
    sessions: [session],
    defaultPermissionMode: 'auto',
    memoryEnabled: true,
    environment: { platform: 'linux', os: 'linux', node: '24', cwd: '/virtual/workspace' },
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/bootstrap') {
      await route.fulfill({ json: bootstrap });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}`) {
      await route.fulfill({ json: detail });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/events`) {
      await route.fulfill({ json: { events: [], latestSeq: 0 } });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/stream`) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': ok\n\n',
      });
      return;
    }
    if (url.pathname === '/api/approvals') {
      await route.fulfill({ json: { approvals: [] } });
      return;
    }
    await route.continue();
  });
  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('chat-view')).toBeVisible();
  const linkMessage = page.getByTestId('message-assistant').filter({ hasText: '请查看' }).last();
  await expect(linkMessage).toBeVisible();
  await linkMessage.getByTestId('file-link').click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByTestId('files-page').locator('.alert.error')).toContainText('尚未添加工作区');
});

const MOCK_SESSION_NOW = '2026-12-30T00:00:00.000Z';

function buildMockSession(sessionId: string) {
  const session = {
    id: sessionId,
    workspaceId: 'virtual-workspace',
    title: '响应式布局演示',
    modelRef: 'Fixture/demo',
    permissionMode: 'auto',
    status: 'idle',
    createdAt: MOCK_SESSION_NOW,
    updatedAt: MOCK_SESSION_NOW,
    archived: false,
    contextEpoch: 0,
  };
  const detail = {
    session,
    workspace: {
      id: 'virtual-workspace',
      path: '/virtual/workspace',
      pathReal: '/virtual/workspace',
      name: 'virtual',
      createdAt: MOCK_SESSION_NOW,
    },
    messages: [
      {
        id: 'msg-user-1',
        sessionId,
        seq: 1,
        role: 'user',
        kind: 'user',
        content: '你好',
        internal: false,
        epoch: 0,
        createdAt: MOCK_SESSION_NOW,
      },
      {
        id: 'msg-assistant-1',
        sessionId,
        seq: 2,
        role: 'assistant',
        kind: 'assistant',
        content: '布局正常。',
        internal: false,
        epoch: 0,
        createdAt: MOCK_SESSION_NOW,
      },
    ],
    turns: [],
    runs: [],
    usage: {},
    callUsage: [],
    snapshots: [],
    pendingApprovals: [],
    reviews: [],
    changes: [],
    maxContextTokens: 100000,
  };
  const bootstrap = {
    needsOnboarding: false,
    config: {
      settings: {
        permissionMode: 'auto',
        rounds: { default: 10, limit: 50 },
        memory: { enabled: true },
        compaction: { threshold: 0.8 },
        command: { timeoutMs: 120000 },
      },
      models: null,
      needs_onboarding: false,
      data_dir: '/virtual/cra2',
      config_errors: [],
    },
    presets: [],
    workspaces: [],
    sessions: [session],
    defaultPermissionMode: 'auto',
    memoryEnabled: true,
    environment: { platform: 'linux', os: 'linux', node: '24', cwd: '/virtual/workspace' },
  };
  return { bootstrap, detail };
}

/** Mounts the chat view against a single fake session with optional pending approvals. */
async function mockChatSession(
  page: Page,
  sessionId: string,
  approvals: Array<Record<string, unknown>> = [],
): Promise<void> {
  const { bootstrap, detail } = buildMockSession(sessionId);
  let pending = [...approvals];
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/bootstrap') {
      await route.fulfill({ json: bootstrap });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}`) {
      await route.fulfill({ json: detail });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/events`) {
      await route.fulfill({ json: { events: [], latestSeq: 0 } });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/stream`) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': ok\n\n',
      });
      return;
    }
    if (url.pathname === '/api/approvals') {
      await route.fulfill({ json: { approvals: pending } });
      return;
    }
    if (url.pathname.startsWith('/api/approvals/') && url.pathname.endsWith('/decision')) {
      const current = pending[0] ?? {};
      pending = [];
      await route.fulfill({
        json: {
          approval: {
            ...current,
            status: 'denied',
            decision: { allow: false, scope: 'once', decidedBy: 'user' },
          },
        },
      });
      return;
    }
    await route.continue();
  });
}

test('right panel collapse persists, expands the main column, and works from the keyboard', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  await mockChatSession(page, 'layout-demo-session');
  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('chat-view')).toBeVisible();

  const panel = page.getByTestId('right-panel');
  const toggle = page.getByTestId('right-panel-toggle');
  await expect(panel).toBeVisible();
  await expect(panel).toHaveAttribute('id', 'chat-right-panel');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(toggle).toHaveAttribute('aria-controls', 'chat-right-panel');
  await expect(toggle).toHaveAccessibleName('收起右侧面板');
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1),
  ).toBe(true);
  const expandedWidth = await page
    .locator('.chat-column')
    .evaluate((element) => element.getBoundingClientRect().width);

  // Native buttons activate with Enter or Space.
  await toggle.focus();
  await page.keyboard.press('Enter');
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toHaveAccessibleName('展开右侧面板');
  expect(await page.evaluate(() => window.localStorage.getItem('cra2.rightPanelCollapsed'))).toBe('true');
  const collapsedWidth = await page
    .locator('.chat-column')
    .evaluate((element) => element.getBoundingClientRect().width);
  expect(collapsedWidth).toBeGreaterThan(expandedWidth);

  await page.reload();
  await expect(page.getByTestId('chat-view')).toBeVisible();
  await expect(page.getByTestId('right-panel')).toBeHidden();
  await expect(page.getByTestId('right-panel-toggle')).toHaveAttribute('aria-expanded', 'false');
  await expect(page.getByTestId('right-panel-toggle')).toHaveText('展开右侧面板');
  await page.getByTestId('right-panel-toggle').focus();
  await page.keyboard.press('Space');
  await expect(page.getByTestId('right-panel')).toBeVisible();
  expect(await page.evaluate(() => window.localStorage.getItem('cra2.rightPanelCollapsed'))).toBe('false');
});

test('narrow viewport avoids horizontal overflow and keeps the chat key path usable', async ({
  page,
}) => {
  const workspace = makeWorkspaceTemp('narrow-ws');
  writeFileSync(path.join(workspace, 'note.txt'), 'narrow test\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await openConfiguredApp(page);

  await page.evaluate(async (workspacePath) => {
    const workspaceResponse = await fetch('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspacePath }),
    });
    if (!workspaceResponse.ok) {
      throw new Error(`workspace create failed: ${String(workspaceResponse.status)}`);
    }
    const createdWorkspace = (await workspaceResponse.json()) as { workspace: { id: string } };
    const sessionResponse = await fetch('/api/sessions', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ workspaceId: createdWorkspace.workspace.id }),
    });
    if (!sessionResponse.ok) {
      throw new Error(`session create failed: ${String(sessionResponse.status)}`);
    }
    const createdSession = (await sessionResponse.json()) as { session: { id: string } };
    window.localStorage.setItem('cra2.sessionId', createdSession.session.id);
    window.localStorage.setItem('cra2.workspaceId', createdWorkspace.workspace.id);
  }, workspace);
  await page.reload();
  await expect(page.getByTestId('chat-view')).toBeVisible();

  const noOverflow = async (): Promise<boolean> =>
    page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);

  // The right panel stays collapsed by default at narrow widths and does not squeeze the main column.
  const panel = page.getByTestId('right-panel');
  const toggle = page.getByTestId('right-panel-toggle');
  await expect(panel).toBeHidden();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(toggle).toBeVisible();
  expect(await noOverflow()).toBe(true);

  // Composer and message flow remain usable.
  const input = page.getByLabel('消息输入');
  await expect(input).toBeVisible();
  await input.fill('narrow-viewport-test');
  const send = page.getByTestId('send-button');
  await expect(send).toBeEnabled();
  // Enter sends the message, proving the composer key path works without a pointer.
  await input.press('Enter');
  await expect(page.getByTestId('message-user').last()).toContainText('narrow-viewport-test');
  await expect(page.getByTestId('message-assistant').last()).toContainText('收到：narrow-viewport-test');
  expect(await noOverflow()).toBe(true);

  // Opening the panel at narrow width shows an in-viewport overlay drawer.
  await toggle.click();
  await expect(panel).toBeVisible();
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  const panelBox = await panel.boundingBox();
  expect(panelBox).not.toBeNull();
  expect(panelBox?.x ?? -1).toBeGreaterThanOrEqual(0);
  expect((panelBox?.x ?? 0) + (panelBox?.width ?? 0)).toBeLessThanOrEqual(391);
  expect(await noOverflow()).toBe(true);
  await toggle.click();
  await expect(panel).toBeHidden();

  // A mid-narrow viewport also avoids horizontal scrolling.
  await page.setViewportSize({ width: 800, height: 600 });
  await expect(input).toBeVisible();
  expect(await noOverflow()).toBe(true);
});

test('approval modal traps focus, closes with Escape, and returns focus to its reopen control', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const approval = {
    id: 'appr-e2e-1',
    sessionId: 'approval-demo-session',
    runId: 'run-1',
    toolCallId: 'call-1',
    tool: 'write_file',
    args: { path: 'hello.txt' },
    purpose: '创建示例文件',
    risk: { level: 'medium', reasons: ['写入工作区文件需要审批'] },
    status: 'pending',
    createdAt: MOCK_SESSION_NOW,
    timeoutMs: 60000,
  };
  await mockChatSession(page, 'approval-demo-session', [approval]);
  await page.goto(`/?token=${TOKEN}`);

  const modal = page.getByTestId('approval-modal');
  await expect(modal).toBeVisible();
  const dialog = page.getByTestId('approval-dialog');
  await expect(dialog).toHaveAttribute('role', 'dialog');
  await expect(dialog).toHaveAttribute('aria-modal', 'true');
  const labelledBy = await dialog.getAttribute('aria-labelledby');
  expect(labelledBy).not.toBeNull();
  const headingText = await page.evaluate(
    (id) => (id === null ? null : (document.getElementById(id)?.textContent ?? null)),
    labelledBy,
  );
  expect(headingText).toContain('需要审批：写入文件');

  const focusIsInsideDialog = async (): Promise<boolean> =>
    page.evaluate(() => {
      const dialogElement = document.querySelector('[data-testid="approval-dialog"]');
      return (
        dialogElement !== null &&
        document.activeElement !== null &&
        dialogElement.contains(document.activeElement)
      );
    });
  await expect.poll(focusIsInsideDialog).toBe(true);
  for (let index = 0; index < 6; index += 1) {
    await page.keyboard.press('Tab');
    await expect.poll(focusIsInsideDialog).toBe(true);
  }

  // Escape dismisses the modal without deciding; the pending approval stays reachable.
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  const reopen = page.getByTestId('approval-reopen');
  await expect(reopen).toBeVisible();
  await expect(reopen).toContainText('处理待审批（1）');
  await expect(reopen).toBeFocused();

  // Reopen with the keyboard; Escape again returns focus to the trigger button.
  await page.keyboard.press('Enter');
  await expect(modal).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(modal).toHaveCount(0);
  await expect(reopen).toBeFocused();

  // Reopen and deny: the decided approval clears the modal and the reopen control.
  await reopen.click();
  await expect(modal).toBeVisible();
  await page.getByTestId('approval-deny').click();
  await expect(modal).toHaveCount(0);
  await expect(page.getByTestId('approval-reopen')).toHaveCount(0);
});

test('files page discards stale tree/change responses and exposes accessible errors', async ({ page }) => {
  const workspaceA = {
    id: 'ws-a',
    path: '/virtual/a',
    pathReal: '/virtual/a',
    name: 'a',
    createdAt: MOCK_SESSION_NOW,
  };
  const workspaceB = {
    id: 'ws-b',
    path: '/virtual/b',
    pathReal: '/virtual/b',
    name: 'b',
    createdAt: MOCK_SESSION_NOW,
  };
  const sessionA = {
    id: 'sess-a',
    workspaceId: 'ws-a',
    title: '会话 A',
    modelRef: 'Fixture/demo',
    permissionMode: 'auto',
    status: 'idle',
    createdAt: MOCK_SESSION_NOW,
    updatedAt: MOCK_SESSION_NOW,
    archived: false,
    contextEpoch: 0,
  };
  const sessionB = {
    ...sessionA,
    id: 'sess-b',
    workspaceId: 'ws-b',
    title: '会话 B',
  };
  const bootstrap = {
    needsOnboarding: false,
    config: {
      settings: {
        permissionMode: 'auto',
        rounds: { default: 10, limit: 50 },
        memory: { enabled: true },
        compaction: { threshold: 0.8 },
        command: { timeoutMs: 120000 },
      },
      models: null,
      needs_onboarding: false,
      data_dir: '/virtual/cra2',
      config_errors: [],
    },
    presets: [],
    workspaces: [workspaceA, workspaceB],
    sessions: [sessionA, sessionB],
    defaultPermissionMode: 'auto',
    memoryEnabled: true,
    environment: { platform: 'linux', os: 'linux', node: '24', cwd: '/virtual/a' },
  };
  const detailFor = (session: typeof sessionA, workspace: typeof workspaceA, changes: unknown[]) => ({
    session,
    workspace,
    messages: [],
    turns: [],
    runs: [],
    usage: {},
    callUsage: [],
    snapshots: [],
    pendingApprovals: [],
    reviews: [],
    changes,
    maxContextTokens: 100000,
  });
  const oldChange = {
    snapshotId: 'snap-a',
    kind: 'create',
    path: 'old-change.txt',
    addedLines: 1,
    removedLines: 0,
    diff: '+old',
  };
  const newChange = {
    snapshotId: 'snap-b',
    kind: 'update',
    path: 'new-change.txt',
    addedLines: 2,
    removedLines: 1,
    diff: '+new',
  };

  let treeAGate: Promise<void> | null = null;
  let releaseTreeA: () => void = () => undefined;
  let detailAGate: Promise<void> | null = null;
  let releaseDetailA: () => void = () => undefined;
  let failTreeB = false;
  let failDetailB = false;
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/bootstrap') {
      await route.fulfill({ json: bootstrap });
      return;
    }
    if (url.pathname === '/api/sessions/sess-a/events') {
      await route.fulfill({ json: { events: [], latestSeq: 0 } });
      return;
    }
    if (url.pathname === '/api/sessions/sess-a/stream') {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': ok\n\n',
      });
      return;
    }
    if (url.pathname === '/api/approvals') {
      await route.fulfill({ json: { approvals: [] } });
      return;
    }
    if (url.pathname === '/api/sessions/sess-a') {
      if (detailAGate !== null) {
        await detailAGate;
      }
      await route.fulfill({ json: detailFor(sessionA, workspaceA, [oldChange]) });
      return;
    }
    if (url.pathname === '/api/sessions/sess-b') {
      if (failDetailB) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'internal_error', message: '读取变更失败' } }),
        });
        return;
      }
      await route.fulfill({ json: detailFor(sessionB, workspaceB, [newChange]) });
      return;
    }
    if (url.pathname === '/api/workspaces/ws-a/files/tree') {
      if (treeAGate !== null) {
        await treeAGate;
      }
      await route.fulfill({
        json: { workspaceId: 'ws-a', path: '.', depth: 2, tree: 'old.txt\n', truncated: false },
      });
      return;
    }
    if (url.pathname === '/api/workspaces/ws-b/files/tree') {
      if (failTreeB) {
        await route.fulfill({
          status: 500,
          contentType: 'application/json',
          body: JSON.stringify({ error: { code: 'internal_error', message: '目录树读取失败' } }),
        });
        return;
      }
      await route.fulfill({
        json: { workspaceId: 'ws-b', path: '.', depth: 2, tree: 'new.txt\n', truncated: false },
      });
      return;
    }
    await route.continue();
  });

  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('chat-view')).toBeVisible();
  await page.getByRole('button', { name: '文件浏览', exact: true }).click();
  await expect(page.getByTestId('files-page')).toBeVisible();
  await expect(page.getByLabel('文件工作区')).toHaveValue('ws-a');

  // Switching workspace while a tree request is in flight discards its late response.
  treeAGate = new Promise<void>((resolve) => {
    releaseTreeA = resolve;
  });
  const staleTreeResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/workspaces/ws-a/files/tree',
  );
  await page.getByRole('button', { name: '加载目录', exact: true }).click();
  await expect(page.getByTestId('file-tree-loading')).toBeVisible();
  await page.getByLabel('文件工作区').selectOption('ws-b');
  await expect(page.getByRole('button', { name: '加载目录', exact: true })).toBeEnabled();
  releaseTreeA();
  treeAGate = null;
  await (await staleTreeResponse).finished();
  await flushBrowserFrames(page);
  await expect(page.getByTestId('file-tree')).toHaveCount(0);
  await expect(page.getByTestId('files-page')).not.toContainText('old.txt');

  await page.getByRole('button', { name: '加载目录', exact: true }).click();
  await expect(page.getByTestId('file-tree')).toContainText('new.txt');
  await expect(page.getByTestId('file-tree')).not.toContainText('old.txt');

  // Tree errors are announced as alerts.
  failTreeB = true;
  await page.getByRole('button', { name: '加载目录', exact: true }).click();
  await expect(page.getByTestId('file-tree-error')).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('file-tree-error')).toContainText('目录树读取失败');
  failTreeB = false;

  // Switching change session while a session-detail request is in flight discards it.
  await expect(page.getByLabel('变更对比会话')).toHaveValue('sess-a');
  detailAGate = new Promise<void>((resolve) => {
    releaseDetailA = resolve;
  });
  const staleDetailResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' && new URL(response.url()).pathname === '/api/sessions/sess-a',
  );
  await page.getByRole('button', { name: '加载变更', exact: true }).click();
  await expect(page.getByTestId('change-loading')).toBeVisible();
  await page.getByLabel('变更对比会话').selectOption('sess-b');
  await expect(page.getByRole('button', { name: '加载变更', exact: true })).toBeEnabled();
  releaseDetailA();
  detailAGate = null;
  await (await staleDetailResponse).finished();
  await flushBrowserFrames(page);
  await expect(page.getByTestId('files-page')).not.toContainText('old-change.txt');
  await expect(page.getByTestId('files-page')).toContainText('该会话暂无文件变更');

  await page.getByRole('button', { name: '加载变更', exact: true }).click();
  await expect(page.getByTestId('files-page')).toContainText('new-change.txt');
  await expect(page.getByTestId('files-page')).not.toContainText('old-change.txt');

  // Change errors are announced as alerts.
  failDetailB = true;
  await page.getByRole('button', { name: '加载变更', exact: true }).click();
  await expect(page.getByTestId('change-error')).toHaveAttribute('role', 'alert');
  await expect(page.getByTestId('change-error')).toContainText('读取变更失败');
  failDetailB = false;
});

test('memory and usage pages discard stale responses across filters, searches and session details', async ({
  page,
}) => {
  const workspace = {
    id: 'ws-stale',
    path: '/virtual/stale',
    pathReal: '/virtual/stale',
    name: 'stale',
    createdAt: MOCK_SESSION_NOW,
  };
  const bootstrap = {
    needsOnboarding: false,
    config: {
      settings: {
        permissionMode: 'auto',
        rounds: { default: 10, limit: 50 },
        memory: { enabled: true },
        compaction: { threshold: 0.8 },
        command: { timeoutMs: 120000 },
      },
      models: null,
      needs_onboarding: false,
      data_dir: '/virtual/cra2',
      config_errors: [],
    },
    presets: [],
    workspaces: [workspace],
    sessions: [],
    defaultPermissionMode: 'auto',
    memoryEnabled: true,
    environment: { platform: 'linux', os: 'linux', node: '24', cwd: '/virtual/stale' },
  };
  const memoryEntry = (id: string, scope: 'user' | 'project', content: string) => ({
    id,
    scope,
    ...(scope === 'project' ? { projectId: workspace.id } : {}),
    kind: 'semantic',
    key: `key.${id}`,
    content,
    evidence: ['端到端测试'],
    status: 'active',
    origin: 'user',
    quarantined: false,
    importance: 0.5,
    createdAt: MOCK_SESSION_NOW,
    updatedAt: MOCK_SESSION_NOW,
    accessCount: 0,
  });
  const userMemory = memoryEntry('mem-user', 'user', '用户记忆 A');
  const projectMemory = memoryEntry('mem-project', 'project', '项目记忆 B');
  const oldSearchMemory = memoryEntry('mem-old-search', 'user', '旧搜索结果');
  const newSearchMemory = memoryEntry('mem-new-search', 'user', '新搜索结果');
  const emptySearch = {
    entries: [],
    injections: [],
    mode: 'fts',
    truncated: false,
    omitted: 0,
    tokensUsed: 0,
    content: '',
  };
  const summary = (calls: number) => ({
    calls,
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 50,
    cachedInputTokens: 100,
    cacheHitRate: 0.5,
  });
  const detailCall = (id: string, sessionId: string, model: string) => ({
    id,
    sessionId,
    callIndex: 0,
    model,
    inputTokens: 100,
    outputTokens: 20,
    cachedTokens: 50,
    cacheHitRate: 0.5,
    createdAt: MOCK_SESSION_NOW,
  });

  let listGate: Promise<void> | null = null;
  let releaseList: () => void = () => undefined;
  let searchGate: Promise<void> | null = null;
  let releaseSearch: () => void = () => undefined;
  let detailGate: Promise<void> | null = null;
  let releaseDetail: () => void = () => undefined;

  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/bootstrap') {
      await route.fulfill({ json: bootstrap });
      return;
    }
    if (url.pathname === '/api/memory' && route.request().method() === 'GET') {
      const projectId = url.searchParams.get('projectId');
      if (projectId === workspace.id) {
        if (listGate !== null) {
          await listGate;
        }
        await route.fulfill({ json: { memories: [projectMemory, userMemory] } });
        return;
      }
      await route.fulfill({ json: { memories: [userMemory] } });
      return;
    }
    if (url.pathname === '/api/memory/search') {
      const query = url.searchParams.get('q');
      if (query === '旧查询') {
        if (searchGate !== null) {
          await searchGate;
        }
        await route.fulfill({ json: { ...emptySearch, entries: [oldSearchMemory], content: '旧搜索结果' } });
        return;
      }
      if (query === '新查询') {
        await route.fulfill({ json: { ...emptySearch, entries: [newSearchMemory], content: '新搜索结果' } });
        return;
      }
      await route.fulfill({ json: emptySearch });
      return;
    }
    if (url.pathname === '/api/usage' && route.request().method() === 'GET') {
      const sessionId = url.searchParams.get('sessionId');
      if (sessionId === 'sess-a') {
        if (detailGate !== null) {
          await detailGate;
        }
        await route.fulfill({
          json: {
            summary: summary(1),
            sessions: [],
            sessionId: 'sess-a',
            calls: [detailCall('call-old', 'sess-a', 'model-a')],
          },
        });
        return;
      }
      if (sessionId === 'sess-b') {
        await route.fulfill({
          json: {
            summary: summary(1),
            sessions: [],
            sessionId: 'sess-b',
            calls: [detailCall('call-new', 'sess-b', 'model-b')],
          },
        });
        return;
      }
      await route.fulfill({
        json: {
          summary: summary(2),
          sessions: [
            { sessionId: 'sess-a', title: '会话 A', summary: summary(1) },
            { sessionId: 'sess-b', title: '会话 B', summary: summary(1) },
          ],
        },
      });
      return;
    }
    await route.continue();
  });

  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('empty-chat-page')).toBeVisible();

  // Memory list: a slow earlier filter response must not overwrite the newer filter result.
  listGate = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  await page.getByRole('button', { name: '记忆', exact: true }).click();
  await expect(page.getByTestId('memory-page')).toBeVisible();
  await expect(page.getByTestId('memory-page')).toContainText('加载中');
  const staleListResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/memory' &&
      new URL(response.url()).searchParams.get('projectId') === workspace.id,
  );
  await page.getByLabel('项目工作区（筛选）').selectOption('');
  await expect(page.getByTestId('memory-card')).toHaveCount(1);
  await expect(page.getByTestId('memory-page')).toContainText('用户记忆 A');
  await expect(page.getByTestId('memory-page')).not.toContainText('项目记忆 B');
  releaseList();
  listGate = null;
  await (await staleListResponse).finished();
  await flushBrowserFrames(page);
  await expect(page.getByTestId('memory-card')).toHaveCount(1);
  await expect(page.getByTestId('memory-page')).toContainText('用户记忆 A');
  await expect(page.getByTestId('memory-page')).not.toContainText('项目记忆 B');

  // Memory search: an older search response must not replace a newer search result.
  searchGate = new Promise<void>((resolve) => {
    releaseSearch = resolve;
  });
  await page.getByLabel('搜索记忆').fill('旧查询');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  await page.getByLabel('搜索记忆').fill('新查询');
  await page.getByRole('button', { name: '搜索', exact: true }).click();
  const staleSearchResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/memory/search' &&
      new URL(response.url()).searchParams.get('q') === '旧查询',
  );
  await expect(page.getByTestId('memory-search-result')).toContainText('命中 1 条');
  await expect(page.getByTestId('memory-page')).toContainText('新搜索结果');
  releaseSearch();
  searchGate = null;
  await (await staleSearchResponse).finished();
  await flushBrowserFrames(page);
  await expect(page.getByTestId('memory-page')).toContainText('新搜索结果');
  await expect(page.getByTestId('memory-page')).not.toContainText('旧搜索结果');

  // Changing a filter clears the previous search view immediately.
  await page.getByLabel('项目工作区（筛选）').selectOption(workspace.id);
  await expect(page.getByTestId('memory-search-result')).toHaveCount(0);
  await expect(page.getByTestId('memory-card')).toHaveCount(2);
  await expect(page.getByTestId('memory-page')).toContainText('项目记忆 B');

  // Usage details: a slow earlier session response must not overwrite the newer session detail.
  await page.getByRole('button', { name: '用量与缓存', exact: true }).click();
  await expect(page.getByTestId('usage-page')).toBeVisible();
  await expect(page.getByTestId('usage-page')).toContainText('会话 A');
  await expect(page.getByTestId('usage-page')).toContainText('会话 B');
  detailGate = new Promise<void>((resolve) => {
    releaseDetail = resolve;
  });
  await page
    .getByRole('row', { name: /会话 A/ })
    .getByRole('button', { name: '调用明细' })
    .click();
  await expect(page.getByTestId('usage-session-loading')).toBeVisible();
  const staleDetailResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'GET' &&
      new URL(response.url()).pathname === '/api/usage' &&
      new URL(response.url()).searchParams.get('sessionId') === 'sess-a',
  );
  await page
    .getByRole('row', { name: /会话 B/ })
    .getByRole('button', { name: '调用明细' })
    .click();
  await expect(page.getByTestId('usage-session-loading')).toHaveCount(0);
  await expect(page.getByTestId('usage-page')).toContainText('model-b');
  await expect(page.getByTestId('usage-page')).not.toContainText('model-a');
  releaseDetail();
  detailGate = null;
  await (await staleDetailResponse).finished();
  await flushBrowserFrames(page);
  await expect(page.getByTestId('usage-page')).toContainText('model-b');
  await expect(page.getByTestId('usage-page')).not.toContainText('model-a');
});

test('overlapping preview and approval modals only let the top dialog handle Escape and Tab', async ({
  page,
}) => {
  await page.setViewportSize({ width: 1280, height: 800 });
  const sessionId = 'dual-modal-session';
  const session = {
    id: sessionId,
    workspaceId: 'virtual-workspace',
    title: '双模态',
    modelRef: 'Fixture/demo',
    permissionMode: 'ask',
    status: 'idle',
    createdAt: MOCK_SESSION_NOW,
    updatedAt: MOCK_SESSION_NOW,
    archived: false,
    contextEpoch: 0,
  };
  const call = { id: 'call_dual_1', name: 'read_file', args: { path: 'big.txt' } };
  const detail = {
    session,
    workspace: {
      id: 'virtual-workspace',
      path: '/virtual/workspace',
      pathReal: '/virtual/workspace',
      name: 'virtual',
      createdAt: MOCK_SESSION_NOW,
    },
    messages: [
      {
        id: 'msg-user-1',
        sessionId,
        seq: 1,
        role: 'user',
        kind: 'user',
        content: '读取文件',
        internal: false,
        epoch: 0,
        createdAt: MOCK_SESSION_NOW,
      },
      {
        id: 'msg-assistant-1',
        sessionId,
        seq: 2,
        role: 'assistant',
        kind: 'assistant',
        content: '',
        toolCalls: [call],
        internal: false,
        epoch: 0,
        createdAt: MOCK_SESSION_NOW,
      },
    ],
    turns: [],
    runs: [],
    usage: {},
    callUsage: [],
    snapshots: [],
    pendingApprovals: [],
    reviews: [],
    changes: [],
    maxContextTokens: 100000,
  };
  const events = [
    {
      seq: 1,
      ts: MOCK_SESSION_NOW,
      sessionId,
      type: 'tool.completed',
      data: {
        toolCallId: call.id,
        ok: true,
        durationMs: 5,
        truncated: true,
        preview: 'preview',
        fullOutputPath: '/srv/cra2/artifacts/sess/call_dual_1.txt',
      },
    },
  ];
  const approval = {
    id: 'appr-dual-1',
    sessionId,
    runId: 'run-1',
    toolCallId: call.id,
    tool: 'write_file',
    args: { path: 'x.txt' },
    purpose: '双模态测试',
    risk: { level: 'medium', reasons: ['写入需要审批'] },
    status: 'pending',
    createdAt: MOCK_SESSION_NOW,
    timeoutMs: 60000,
  };
  const bootstrap = {
    needsOnboarding: false,
    config: {
      settings: {
        permissionMode: 'auto',
        rounds: { default: 10, limit: 50 },
        memory: { enabled: true },
        compaction: { threshold: 0.8 },
        command: { timeoutMs: 120000 },
      },
      models: null,
      needs_onboarding: false,
      data_dir: '/virtual/cra2',
      config_errors: [],
    },
    presets: [],
    workspaces: [],
    sessions: [session],
    defaultPermissionMode: 'auto',
    memoryEnabled: true,
    environment: { platform: 'linux', os: 'linux', node: '24', cwd: '/virtual/workspace' },
  };
  await page.route('**/api/**', async (route) => {
    const url = new URL(route.request().url());
    if (url.pathname === '/api/bootstrap') {
      await route.fulfill({ json: bootstrap });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}`) {
      await route.fulfill({ json: detail });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/events`) {
      await route.fulfill({ json: { events, latestSeq: 1 } });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/stream`) {
      await route.fulfill({
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
        body: ': ok\n\n',
      });
      return;
    }
    if (url.pathname === `/api/sessions/${sessionId}/artifacts/${call.id}`) {
      await route.fulfill({
        json: { sessionId, toolCallId: call.id, content: '完整输出内容', byteLength: 18 },
      });
      return;
    }
    if (url.pathname === '/api/approvals') {
      await route.fulfill({ json: { approvals: [approval] } });
      return;
    }
    await route.continue();
  });

  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('chat-view')).toBeVisible();
  const approvalModal = page.getByTestId('approval-modal');
  await expect(approvalModal).toBeVisible();
  const previewButton = page.getByTestId('tool-artifact-preview');
  await expect(previewButton).toBeVisible();
  await previewButton.evaluate((element) => {
    (element as HTMLButtonElement).click();
  });
  const outputDialog = page.getByTestId('tool-output-dialog');
  await expect(outputDialog).toBeVisible();
  await expect(page.getByTestId('tool-output-content')).toContainText('完整输出内容');
  await expect(approvalModal).toBeVisible();

  const focusInsidePreview = async (): Promise<boolean> =>
    page.evaluate(() => {
      const dialog = document.querySelector('[data-testid="tool-output-dialog"]');
      return (
        dialog !== null &&
        document.activeElement !== null &&
        dialog.contains(document.activeElement)
      );
    });
  await expect.poll(focusInsidePreview).toBe(true);
  for (let index = 0; index < 3; index += 1) {
    await page.keyboard.press('Tab');
    await expect.poll(focusInsidePreview).toBe(true);
  }

  // Escape closes only the topmost preview modal; the approval stays pending.
  await page.keyboard.press('Escape');
  await expect(page.getByTestId('tool-output-modal')).toHaveCount(0);
  await expect(approvalModal).toBeVisible();

  await page.keyboard.press('Escape');
  await expect(approvalModal).toHaveCount(0);
  await expect(page.getByTestId('approval-reopen')).toBeVisible();
});
