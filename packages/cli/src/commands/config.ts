import { ConfigError, probe as defaultProbe, type ProbeResult } from '@cra2/core';
import type { PermissionMode } from '@cra2/protocol';
import { flagSet, optionValue, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliIo } from '../io.js';
import { configGuidance, createCliConfig, formatErrorMessage } from '../services.js';

export const CONFIG_HELP = `用法：cra2 config [子命令]

子命令：
  show [--json]                       显示配置摘要（默认；API key 仅掩码）
  test [选项]                          调用 core probe API 做连通性自检
       --model <name> / --provider <name> / --thinking <level> / --json
  import [--overwrite]                只读导入旧 ~/.cra/models.json
  set default <Provider/model>        修改默认模型（models.json 必须有效）
  set permissionMode <ask|auto|full>  修改默认权限模式（settings.json）

-h, --help                            显示本帮助`;

const PERMISSION_MODES = new Set<PermissionMode>(['ask', 'auto', 'full']);

function renderSummary(io: CliIo, config: ReturnType<typeof createCliConfig>): void {
  const snapshot = config.getSnapshot();
  const models = snapshot.models;
  io.stdout(`数据目录：${snapshot.data_dir}\n`);
  io.stdout(`配置状态：${snapshot.needs_onboarding ? '未完成（需要 Web 引导或环境变量配置）' : '已就绪'}\n`);
  if (snapshot.config_errors.length > 0) {
    io.stdout(
      `配置错误：\n${snapshot.config_errors.map((item) => `  - ${formatErrorMessage(item)}`).join('\n')}\n`,
    );
  }
  if (models === null) {
    io.stdout('models.json：不存在或无法解析\n');
  } else {
    io.stdout(`默认模型：${models.default}\n`);
    io.stdout('供应商：\n');
    for (const provider of models.providers) {
      const modelNames = provider.models
        .map((entry) => (typeof entry === 'string' ? entry : entry.name))
        .join(', ');
      const key = provider.has_api_key
        ? `已配置（${provider.api_key_masked ?? '已掩码'}）`
        : '未配置';
      io.stdout(`  - ${provider.name}：${provider.base_url}；模型：${modelNames}；API key：${key}\n`);
    }
  }
  const settings = snapshot.settings;
  io.stdout(
    `设置：权限模式=${settings.permissionMode}；记忆=${settings.memory.enabled ? '启用' : '关闭'}；压缩阈值=${String(settings.compaction.threshold)}；命令超时=${String(settings.command.timeoutMs)}ms\n`,
  );
  const envVars = config.readEnvVars();
  if (!envVars.valid) {
    io.stdout(`env-vars.json 无效：${formatErrorMessage(envVars.errors.join('; '))}\n`);
  } else if (envVars.entries.length === 0) {
    io.stdout('环境变量登记：无\n');
  } else {
    io.stdout(`环境变量登记：${envVars.entries.map((entry) => entry.name).join(', ')}\n`);
  }
}

async function runConfigTest(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
  config: ReturnType<typeof createCliConfig>,
): Promise<number> {
  const parsed = parseCommandArgs(argv, [
    { name: 'model', takesValue: true },
    { name: 'provider', takesValue: true },
    { name: 'thinking', takesValue: true },
    { name: 'json' },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${CONFIG_HELP}\n`);
    return 0;
  }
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
  let result: ProbeResult;
  try {
    result = deps.probe !== undefined ? await deps.probe(resolved) : await defaultProbe(resolved);
  } catch (error) {
    throw new CliError(`连通性自检失败：${formatErrorMessage(error)}`, 2);
  }
  if (flagSet(parsed, 'json')) {
    io.stdout(`${JSON.stringify(result, null, 2)}\n`);
  } else if (result.status === 'ok') {
    io.stdout(`连通性正常：${result.modelRef}（模型 ${result.model}）\n`);
  } else {
    io.stdout(
      `连通性失败（${result.status}）：${result.modelRef}${result.detail !== '' ? ` - ${result.detail}` : ''}\n`,
    );
  }
  return result.status === 'ok' ? 0 : 1;
}

function runConfigImport(
  io: CliIo,
  config: ReturnType<typeof createCliConfig>,
  argv: readonly string[],
): number {
  const parsed = parseCommandArgs(argv, [
    { name: 'overwrite' },
    { name: 'help', alias: 'h' },
  ]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${CONFIG_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`import 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const result = config.importLegacy({ overwrite: flagSet(parsed, 'overwrite') });
  if (result.status === 'imported') {
    io.stdout(`已导入旧配置：${result.sourcePath}\n`);
    return 0;
  }
  if (result.status === 'not_found') {
    io.stdout(`未找到旧配置：${result.sourcePath || '~/.cra/models.json'}\n`);
    return 1;
  }
  if (result.status === 'exists') {
    io.stderr(
      `目标 models.json 已存在；如需覆盖请显式添加 --overwrite（旧配置：${result.sourcePath}）。\n`,
    );
    return 1;
  }
  io.stderr(`旧配置无效（${result.sourcePath}）：${formatErrorMessage(result.error ?? '未知错误')}\n`);
  return 2;
}

function runConfigSet(
  io: CliIo,
  config: ReturnType<typeof createCliConfig>,
  argv: readonly string[],
): number {
  const parsed = parseCommandArgs(argv, [{ name: 'help', alias: 'h' }]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${CONFIG_HELP}\n`);
    return 0;
  }
  const [key, value, ...rest] = parsed.positionals;
  if (key === undefined || value === undefined || rest.length > 0) {
    throw new CliUsageError('用法：cra2 config set default <Provider/model> 或 cra2 config set permissionMode <ask|auto|full>');
  }
  if (key === 'default') {
    const loaded = config.readModels();
    if (!loaded.exists) {
      io.stderr(`错误：models.json 不存在。\n${configGuidance()}\n`);
      return 2;
    }
    if (!loaded.valid || loaded.models === null) {
      io.stderr(`错误：当前 models.json 无法解析：${formatErrorMessage(loaded.errors.join('; '))}\n`);
      return 2;
    }
    const slash = value.indexOf('/');
    if (slash <= 0 || slash === value.length - 1) {
      io.stderr(`错误：默认模型必须是 "Provider/model" 格式，得到：${value}\n`);
      return 2;
    }
    const providerName = value.slice(0, slash);
    const modelName = value.slice(slash + 1);
    const provider = loaded.models.providers.find((item) => item.name === providerName);
    if (provider === undefined) {
      const available = loaded.models.providers.map((item) => item.name).join(', ');
      io.stderr(`错误：供应商 "${providerName}" 不存在（可用：${available}）。\n`);
      return 2;
    }
    const names = provider.models.map((entry) => (typeof entry === 'string' ? entry : entry.name));
    if (!names.includes(modelName)) {
      io.stderr(
        `错误：模型 "${modelName}" 不在供应商 "${providerName}" 的清单内（可用：${names.join(', ')}）。\n`,
      );
      return 2;
    }
    try {
      config.writeModels({ ...loaded.models, default: value });
    } catch (error) {
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return 2;
    }
    io.stdout(`已设置默认模型：${value}\n`);
    return 0;
  }
  if (key === 'permissionMode') {
    if (!PERMISSION_MODES.has(value as PermissionMode)) {
      io.stderr(`错误：permissionMode 必须是 ask | auto | full，得到：${value}\n`);
      return 2;
    }
    try {
      config.updateSettings({ permissionMode: value });
    } catch (error) {
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return 2;
    }
    io.stdout(`已设置默认权限模式：${value}\n`);
    return 0;
  }
  throw new CliUsageError(`不支持的配置项 "${key}"（支持：default、permissionMode）`);
}

/** Non-interactive configuration summary / probe / legacy import / minimal set. */
export async function runConfig(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const sub = argv[0];
  if (sub === '--help' || sub === '-h' || sub === 'help') {
    io.stdout(`${CONFIG_HELP}\n`);
    return 0;
  }
  const config = createCliConfig(io, deps);
  if (sub === undefined) {
    renderSummary(io, config);
    return 0;
  }
  if (sub === 'show') {
    const rest = argv.slice(1);
    const parsed = parseCommandArgs(rest, [{ name: 'json' }, { name: 'help', alias: 'h' }]);
    if (flagSet(parsed, 'help')) {
      io.stdout(`${CONFIG_HELP}\n`);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`show 不接受位置参数：${parsed.positionals.join(' ')}`);
    }
    if (flagSet(parsed, 'json')) {
      const snapshot = config.getSnapshot();
      io.stdout(
        `${JSON.stringify(
          { ...snapshot, config_errors: snapshot.config_errors.map(formatErrorMessage) },
          null,
          2,
        )}\n`,
      );
    } else {
      renderSummary(io, config);
    }
    return 0;
  }
  if (sub === 'test') {
    return runConfigTest(argv.slice(1), io, deps, config);
  }
  if (sub === 'import') {
    return runConfigImport(io, config, argv.slice(1));
  }
  if (sub === 'set') {
    return runConfigSet(io, config, argv.slice(1));
  }
  throw new CliUsageError(`未知配置子命令：${sub}（可用：show、test、import、set）`);
}
