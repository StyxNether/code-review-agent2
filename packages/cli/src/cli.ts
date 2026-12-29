import { flagSet, parseCommandArgs } from './args.js';
import { runConfig } from './commands/config.js';
import { runEval } from './commands/eval.js';
import { runReview } from './commands/review.js';
import { runServe, SERVE_HELP } from './commands/serve.js';
import { runSessions } from './commands/sessions.js';
import { runUninstall } from './commands/uninstall.js';
import type { CliDeps } from './deps.js';
import { CliError, CliUsageError } from './errors.js';
import { createNodeIo, type CliIo } from './io.js';
import { cliVersion } from './paths.js';
import { formatErrorMessage } from './services.js';

export const CLI_PACKAGE_NAME = '@cra2/cli' as const;
export const CLI_VERSION = cliVersion();

export const GLOBAL_HELP = `cra2 — code-review-agent2 命令行（本地单用户 Coding Agent + 代码审查助手）

用法：cra2 [命令] [选项]

命令：
  cra2 [serve]                 启动本地 Web 服务并打开浏览器（无配置进入 Web 引导）
  cra2 serve [--port <n>] [--no-open]
  cra2 review <path...> | -    非交互代码审查（默认静态审查；支持 --json/-o/--per-file）
  cra2 config [show|test|import|set]
                               配置摘要、连通性自检、导入旧 ~/.cra、最小设置
  cra2 sessions [list|show|export|delete]
                               会话管理（列表/查看/导出/删除）
  cra2 eval [--fixture <name|file>] [--json] [-o <file>]
                               运行离线评测（确定性断言/契约/trace/token 缓存报告）
  cra2 uninstall               分级确认卸载（只清数据目录与已登记环境变量）
  cra2 --version              显示版本
  cra2 --help                 显示本帮助

各命令详细选项：cra2 <命令> --help。
数据目录：CRA2_HOME 或 ~/.cra2；环境变量前缀 CRA2_*；Web 首次使用无需手动配置。`;

async function dispatch(command: string, args: readonly string[], io: CliIo, deps: CliDeps): Promise<number> {
  switch (command) {
    case 'serve':
      return runServe(args, io, deps);
    case 'review':
      return runReview(args, io, deps);
    case 'config':
      return runConfig(args, io, deps);
    case 'sessions':
      return runSessions(args, io, deps);
    case 'eval':
      return runEval(args, io, deps);
    case 'uninstall':
      return runUninstall(args, io, deps);
    default:
      throw new CliUsageError(`未知命令：${command}`);
  }
}

/**
 * Executes one CLI invocation and returns the process exit code. All output
 * goes through the injected `io`; errors are formatted with secrets masked.
 */
export async function runCli(
  argv: readonly string[],
  io: CliIo = createNodeIo(),
  deps: CliDeps = {},
): Promise<number> {
  try {
    const first = argv[0];
    if (first === undefined) {
      return runServe([], io, deps);
    }
    if (first === '--version' || first === '-v' || first === 'version') {
      io.stdout(`cra2 ${CLI_VERSION}\n`);
      return 0;
    }
    if (first === '--help' || first === '-h') {
      io.stdout(`${GLOBAL_HELP}\n`);
      return 0;
    }
    if (first === 'help') {
      const topic = argv[1];
      if (topic === undefined) {
        io.stdout(`${GLOBAL_HELP}\n`);
        return 0;
      }
      const topicArgs = ['--help'];
      switch (topic) {
        case 'serve':
          io.stdout(`${SERVE_HELP}\n`);
          return 0;
        case 'review':
        case 'config':
        case 'sessions':
        case 'eval':
        case 'uninstall':
          return dispatch(topic, topicArgs, io, deps);
        default:
          throw new CliUsageError(`未知帮助主题：${topic}`);
      }
    }
    if (first.startsWith('-')) {
      const parsed = parseCommandArgs(argv, [{ name: 'version', alias: 'v' }, { name: 'help', alias: 'h' }]);
      if (flagSet(parsed, 'version')) {
        io.stdout(`cra2 ${CLI_VERSION}\n`);
        return 0;
      }
      if (flagSet(parsed, 'help')) {
        io.stdout(`${GLOBAL_HELP}\n`);
        return 0;
      }
      throw new CliUsageError(`未知全局选项：${first}`);
    }
    return await dispatch(first, argv.slice(1), io, deps);
  } catch (error) {
    if (error instanceof CliUsageError) {
      io.stderr(`错误：${formatErrorMessage(error)}\n提示：运行 cra2 --help 查看用法。\n`);
      return 2;
    }
    if (error instanceof CliError) {
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return error.exitCode;
    }
    io.stderr(`错误：${formatErrorMessage(error)}\n`);
    return 2;
  }
}
