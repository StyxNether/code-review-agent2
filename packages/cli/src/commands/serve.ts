import { existsSync } from 'node:fs';
import path from 'node:path';
import { startServer } from '@cra2/server';
import { flagSet, optionValue, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliIo } from '../io.js';
import { defaultWebDistDir } from '../paths.js';
import {
  createCliConfig,
  envWriterFor,
  formatErrorMessage,
  warnInvalidSettings,
} from '../services.js';

export const SERVE_HELP = `用法：cra2 [serve] [选项]

启动本地 Web 服务（仅监听 127.0.0.1），打印一次性访问 URL 并打开默认浏览器；
尚无配置时浏览器会自动进入首次引导（Web onboarding）。

选项：
  --port <n>    指定监听端口（1-65535；默认随机端口或 CRA2_PORT）
  --no-open     不自动打开浏览器，只打印 URL
  -h, --help    显示本帮助

前台运行；按 Ctrl+C 优雅停止服务。`;

function parsePort(raw: string | undefined): number | undefined {
  if (raw === undefined) {
    return undefined;
  }
  if (!/^[0-9]+$/.test(raw)) {
    throw new CliUsageError(`端口必须是 1-65535 的整数，得到：${raw}`);
  }
  const port = Number.parseInt(raw, 10);
  if (port < 1 || port > 65_535) {
    throw new CliUsageError(`端口必须是 1-65535 的整数，得到：${raw}`);
  }
  return port;
}

async function waitForShutdown(signal?: AbortSignal): Promise<void> {
  if (signal !== undefined) {
    if (signal.aborted) {
      return;
    }
    await new Promise<void>((resolve) => {
      signal.addEventListener('abort', () => resolve(), { once: true });
    });
    return;
  }
  await new Promise<void>((resolve) => {
    const stop = (): void => {
      process.off('SIGINT', stop);
      process.off('SIGTERM', stop);
      resolve();
    };
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
  });
}

/** Foreground `cra2` / `cra2 serve`: starts the server, prints URL, blocks until interrupted. */
export async function runServe(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommandArgs(argv, [
    { name: 'port', takesValue: true },
    { name: 'no-open' },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${SERVE_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`serve 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const port = parsePort(optionValue(parsed, 'port'));
  const config = createCliConfig(io, deps);
  const webDistDir = defaultWebDistDir();
  const distIndex = path.join(webDistDir, 'index.html');
  if (!existsSync(distIndex)) {
    io.stderr(
      `提示：未找到 Web 前端构建产物（${distIndex}）；请先运行 pnpm -r build，否则浏览器页面不可用。\n`,
    );
  }
  const needsOnboarding = config.needsOnboarding();
  warnInvalidSettings(io, config.readSettings());
  const start = deps.startServer ?? startServer;
  let server;
  try {
    server = await start({
      appHome: config.paths.appHome,
      env: io.env,
      envWriter: envWriterFor(io, deps),
      webDistDir,
      defaultCwd: io.cwd,
      logger: {
        info: (message) => io.stderr(`[cra2] ${formatErrorMessage(message)}\n`),
        error: (message, error) => {
          const detail = error === undefined ? '' : `：${formatErrorMessage(error)}`;
          io.stderr(`[cra2] ${formatErrorMessage(message)}${detail}\n`);
        },
      },
      ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
      ...(port !== undefined ? { port } : {}),
    });
  } catch (error) {
    throw new CliError(
      `启动本地服务失败：${error instanceof Error ? error.message : String(error)}`,
      2,
    );
  }
  try {
    io.stdout(`本地服务已启动：${server.url}\n`);
    if (needsOnboarding) {
      io.stdout('当前尚无完整配置；在浏览器中打开上述地址将自动进入首次引导（Web onboarding）。\n');
    }
    io.stdout('按 Ctrl+C 停止服务。\n');
    if (!flagSet(parsed, 'no-open')) {
      io.openBrowser(server.url);
    }
    await waitForShutdown(deps.signal);
  } finally {
    await server.close();
  }
  io.stdout('服务已停止。\n');
  return 0;
}
