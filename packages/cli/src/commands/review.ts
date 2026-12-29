import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  ConfigError,
  createContextManager,
  createCore,
  createLlmSummarizer,
  createReviewRunner,
  ReviewError,
  type EnvInput,
} from '@cra2/core';
import type { PermissionMode } from '@cra2/protocol';
import { flagSet, optionValue, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliIo } from '../io.js';
import {
  activeServer,
  configGuidance,
  createCliConfig,
  formatErrorMessage,
  warnInvalidSettings,
} from '../services.js';

export const REVIEW_HELP = `用法：cra2 review <path...> | - [选项]

非交互代码审查（headless）：默认静态审查，不启用 run_command；任何需要审批的
动作会自动拒绝并说明原因，绝不阻塞。内部统一产出并校验 ReviewResult，再渲染
Markdown 或 JSON。路径根：单目录=该目录，多路径=公共父目录，单文件=父目录，
stdin（-）=当前目录；报告中的路径为 POSIX 相对根路径，stdin 记为 <stdin>。

选项：
  -o, --out <file>        将报告写入文件（Markdown 或 JSON，按 --json 决定）
      --json              输出 JSON 结果（存在【严重】问题时退出码为 1）
      --per-file          逐文件隔离审查（每个文件独立会话；不可与 stdin 同用）
      --no-exec           静态审查（默认；不提供 run_command）
      --allow-exec        允许 run_command（headless 审批语义不变）
      --permission <mode> ask | auto | full（默认 auto；headless 下需审批动作一律拒绝）
      --model <name>      指定模型名
      --provider <name>   指定供应商
      --thinking <level>  思考挡位（如 off / low / medium / high）
      --max-rounds <n>    最大工具轮次（1-50，默认 30）
  -h, --help              显示本帮助

退出码：0 完成；1 仅 --json 模式且存在【严重】问题；2 运行/配置错误（无配置时
打印引导并退出 2）。stdout 只输出结果/JSON，错误输出到 stderr。`;

const PERMISSION_MODES = new Set<PermissionMode>(['ask', 'auto', 'full']);

function parsePermissionMode(raw: string | undefined): PermissionMode {
  const value = raw ?? 'auto';
  if (!PERMISSION_MODES.has(value as PermissionMode)) {
    throw new CliUsageError(`--permission 必须是 ask | auto | full，得到：${value}`);
  }
  return value as PermissionMode;
}

/** Runs non-interactive code review and maps results/errors to CLI exit codes. */
export async function runReview(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommandArgs(argv, [
    { name: 'out', alias: 'o', takesValue: true },
    { name: 'json' },
    { name: 'per-file' },
    { name: 'no-exec' },
    { name: 'allow-exec' },
    { name: 'permission', takesValue: true },
    { name: 'model', takesValue: true },
    { name: 'provider', takesValue: true },
    { name: 'thinking', takesValue: true },
    { name: 'max-rounds', takesValue: true },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${REVIEW_HELP}\n`);
    return 0;
  }
  if (flagSet(parsed, 'no-exec') && flagSet(parsed, 'allow-exec')) {
    throw new CliUsageError('--no-exec 与 --allow-exec 不能同时使用');
  }
  const allowExec = flagSet(parsed, 'allow-exec');
  const perFile = flagSet(parsed, 'per-file');
  const json = flagSet(parsed, 'json');
  const permissionMode = parsePermissionMode(optionValue(parsed, 'permission'));
  const maxRoundsRaw = optionValue(parsed, 'max-rounds');
  let maxRounds: number | undefined;
  if (maxRoundsRaw !== undefined) {
    if (!/^[0-9]+$/.test(maxRoundsRaw)) {
      throw new CliUsageError(`--max-rounds 必须是 1-50 的整数，得到：${maxRoundsRaw}`);
    }
    maxRounds = Number.parseInt(maxRoundsRaw, 10);
    if (maxRounds < 1 || maxRounds > 50) {
      throw new CliUsageError(`--max-rounds 必须是 1-50 的整数，得到：${maxRoundsRaw}`);
    }
  }
  const paths = parsed.positionals;
  if (paths.length === 0) {
    throw new CliUsageError('缺少审查路径；用法：cra2 review <path...> 或 cra2 review -（读取 stdin）');
  }
  const useStdin = paths.includes('-');
  if (useStdin && (paths.length !== 1 || perFile)) {
    throw new CliUsageError('stdin（-）必须单独使用，且不能与 --per-file 同用');
  }

  const config = createCliConfig(io, deps);
  const model = optionValue(parsed, 'model');
  const provider = optionValue(parsed, 'provider');
  const thinking = optionValue(parsed, 'thinking');
  let resolved;
  try {
    resolved = config.resolveModel({
      ...(model !== undefined ? { model } : {}),
      ...(provider !== undefined ? { provider } : {}),
      ...(thinking !== undefined ? { thinking } : {}),
    });
  } catch (error) {
    if (error instanceof ConfigError) {
      io.stderr(`错误：${formatErrorMessage(error)}\n${configGuidance()}\n`);
      return 2;
    }
    throw error;
  }
  if (resolved === null) {
    io.stderr(`错误：尚未配置可用的模型。\n${configGuidance()}\n`);
    return 2;
  }

  // Skip startup recovery when a live server owns the database (Design §11.2).
  const serverRunning = activeServer(config.paths.appHome) !== undefined;
  const core = await createCore({
    appHome: config.paths.appHome,
    env: io.env,
    ...(serverRunning ? { recoverOnOpen: false } : {}),
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
  });
  try {
    const storage = core.storage.current;
    const settingsResult = core.config.readSettings();
    warnInvalidSettings(io, settingsResult);
    const settings = settingsResult.settings;
    const llm = deps.createModel !== undefined ? deps.createModel(resolved) : core.llm.createModel(resolved);
    const context = createContextManager({
      database: storage.database,
      sessions: storage.sessions,
      maxContextTokens: core.config.getMaxContextTokens(),
      modelBudget: (modelRef) => core.config.getModelBudget(modelRef),
      compactionThreshold: settings.compaction.threshold,
      summarizer: createLlmSummarizer({ model: llm }),
      onSummaryFallback: ({ reason, errorMessage }) => {
        io.stderr(
          `警告：上下文压缩摘要回退到确定性折叠（${reason}${errorMessage !== undefined ? `：${errorMessage}` : ''}）\n`,
        );
      },
    });
    const memory = settings.memory.enabled
      ? core.memory.createService({
          appHome: config.paths.appHome,
          ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
        })
      : undefined;
    const timeoutSources: { settingsTimeoutMs?: number; execTimeoutSeconds?: number } = {};
    const settingsTimeoutMs = core.config.getExplicitCommandTimeoutMs();
    if (settingsTimeoutMs !== undefined) {
      timeoutSources.settingsTimeoutMs = settingsTimeoutMs;
    }
    const execTimeoutSeconds = core.config.getExecTimeoutSeconds();
    if (execTimeoutSeconds !== undefined) {
      timeoutSources.execTimeoutSeconds = execTimeoutSeconds;
    }
    const runner = createReviewRunner({
      storage,
      context,
      llm,
      modelRef: resolved.modelRef,
      ...(memory !== undefined ? { memory } : {}),
      appHome: config.paths.appHome,
      dataDir: config.paths.dataDir,
      env: io.env as EnvInput,
      ...(settingsTimeoutMs !== undefined || execTimeoutSeconds !== undefined ? { timeoutSources } : {}),
      onDiagnostic: (diagnostic) => {
        io.stderr(
          `警告：审查会话终态持久化失败（${diagnostic.code}）：${diagnostic.message}\n`,
        );
      },
      ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
    });
    const stdin = useStdin ? await io.readStdin() : undefined;
    const result = await runner.run({
      ...(useStdin ? { stdin: stdin ?? '' } : { paths }),
      cwd: io.cwd,
      format: json ? 'json' : 'markdown',
      perFile,
      allowExec,
      permissionMode,
      modelRef: resolved.modelRef,
      ...(maxRounds !== undefined ? { maxRounds } : {}),
      ...(deps.signal !== undefined ? { signal: deps.signal } : {}),
    });
    const outPath = optionValue(parsed, 'out');
    if (outPath !== undefined && outPath !== '') {
      const absolute = path.resolve(io.cwd, outPath);
      try {
        mkdirSync(path.dirname(absolute), { recursive: true });
        writeFileSync(absolute, result.report, 'utf8');
      } catch (error) {
        throw new CliError(`写入报告失败：${formatErrorMessage(error)}`, 2);
      }
    } else {
      io.stdout(result.report.endsWith('\n') ? result.report : `${result.report}\n`);
    }
    return result.exitCode;
  } catch (error) {
    if (error instanceof ReviewError) {
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return 2;
    }
    throw error;
  } finally {
    await core.close();
  }
}
