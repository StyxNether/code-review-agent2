import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, test, type Page, type Route } from '@playwright/test';

const TOKEN = 'e2e-token-123';

const createdWorkspaces: string[] = [];

function makeWorkspaceTemp(prefix: string): string {
  const dir = mkdtempSync(path.join(tmpdir(), prefix));
  createdWorkspaces.push(dir);
  return dir;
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
  const workspace = makeWorkspaceTemp('cra2-e2e-ws-');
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

  // --- Onboarding wizard ---
  await expect(page.getByTestId('onboarding')).toBeVisible();
  await expect(page.getByTestId('onboarding-preset')).toHaveValue('deepseek');
  await expect(page.getByTestId('onboarding-preset-preview')).toContainText('deepseek-flash');
  await expect(page.getByTestId('onboarding-preset-preview')).toContainText('1.05M tokens');
  await page.getByTestId('onboarding-next').click();

  await page.getByTestId('onboarding-key').fill('sk-e2e-test-key-123456');
  await page.getByLabel(/明文保存在 models\.json/).check();
  await page.getByTestId('onboarding-next').click();

  await expect(page.getByTestId('onboarding-model')).toHaveValue('deepseek-flash');
  await expect(page.getByTestId('onboarding-model-meta')).toContainText('1.05M tokens');
  await expect(page.getByTestId('onboarding-model-meta')).toContainText('工具调用');
  await page.getByTestId('onboarding-next').click();

  await page.getByTestId('onboarding-test').click();
  await expect(page.getByTestId('probe-result')).toContainText('连通性测试通过');
  await page.getByTestId('onboarding-finish').click();
  await expect(page.getByTestId('onboarding')).toHaveCount(0);
  await expect(page.getByTestId('empty-chat-page')).toBeVisible();

  // --- Add workspace & create session ---
  await page.getByLabel('工作区目录路径').fill(workspace);
  await page.getByRole('button', { name: '添加工作区' }).click();
  await expect(page.getByLabel('当前工作区')).not.toHaveValue('');
  await page.getByTestId('new-session').click();
  await expect(page.getByTestId('chat-view')).toBeVisible();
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
  await expect(chatFileLinks).toHaveCount(5);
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
  await expect(page.getByLabel('审查工作区')).not.toHaveValue('');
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
  const workspaceId = await page.evaluate(async () => {
    const response = await fetch('/api/bootstrap');
    const boot = (await response.json()) as { workspaces: Array<{ id: string }> };
    return boot.workspaces[0]?.id ?? '';
  });
  expect(workspaceId).not.toBe('');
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
  const workspace = makeWorkspaceTemp('cra2-e2e-artifact-ws-');
  const lines = Array.from(
    { length: 1600 },
    (_, index) => `big line ${String(index + 1).padStart(4, '0')} ${'x'.repeat(40)}`,
  );
  writeFileSync(path.join(workspace, 'big-output.txt'), `${lines.join('\n')}\n`);

  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();

  const createdWorkspace = await page.evaluate(async (workspacePath) => {
    const response = await fetch('/api/workspaces', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: workspacePath }),
    });
    if (!response.ok) {
      throw new Error(`create workspace failed: ${String(response.status)}`);
    }
    return (await response.json()) as { workspace: { id: string } };
  }, workspace);

  await page.reload();
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();
  await page.getByLabel('当前工作区').selectOption(createdWorkspace.workspace.id);
  await expect(page.getByLabel('当前工作区')).toHaveValue(createdWorkspace.workspace.id);
  await page.getByTestId('new-session').click();
  await expect(page.getByTestId('chat-view')).toBeVisible();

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

  // Escape keeps working after state transitions drop focus from a control:
  // retry (loading removes the focused retry button) and download-in-progress
  // (the download button is disabled while the request is in flight).
  const artifactRoute = /\/api\/sessions\/[^/]+\/artifacts\/[^/]+$/;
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
  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();
  const workspacePath = await page.evaluate(async () => {
    const response = await fetch('/api/bootstrap');
    const data = (await response.json()) as { workspaces: Array<{ path: string }> };
    return data.workspaces[0]?.path ?? '';
  });
  expect(workspacePath).not.toBe('');
  const target = path.join(workspacePath, 'hello.txt');
  if (existsSync(target)) {
    rmSync(target);
  }

  const createdSessionResponse = page.waitForResponse(
    (response) =>
      response.request().method() === 'POST' && new URL(response.url()).pathname === '/api/sessions',
  );
  const newSessionDetailResponse = page.waitForResponse((response) => {
    if (response.request().method() !== 'GET') {
      return false;
    }
    return /^\/api\/sessions\/[^/]+$/.test(new URL(response.url()).pathname);
  });
  await page.getByTestId('new-session').click();
  const createdSession = (await (await createdSessionResponse).json()) as {
    session: { id: string };
  };
  const detailResponse = await newSessionDetailResponse;
  expect(new URL(detailResponse.url()).pathname).toBe(`/api/sessions/${createdSession.session.id}`);
  await expect(page.getByTestId('chat-view')).toBeVisible();
  // New sessions inherit the updated default permission (auto) from the first
  // test; switch this session to ask to force a per-write approval.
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
  const workspace = makeWorkspaceTemp('cra2-e2e-narrow-ws-');
  writeFileSync(path.join(workspace, 'note.txt'), 'narrow test\n');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto(`/?token=${TOKEN}`);
  await expect(page.getByTestId('empty-chat-page').or(page.getByTestId('chat-view'))).toBeVisible();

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
