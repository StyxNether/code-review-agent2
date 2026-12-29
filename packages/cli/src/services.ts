import {
  createConfigService,
  maskSecretsInText,
  resolveConfigPaths,
  type ConfigService,
  type EnvVarWriterPort,
} from '@cra2/core';
import type { CliDeps } from './deps.js';
import { createOsEnvWriter } from './env-writer.js';
import type { CliIo } from './io.js';

/** Resolves the injected OS env writer, falling back to the platform implementation. */
export function envWriterFor(io: CliIo, deps: CliDeps): EnvVarWriterPort {
  return deps.envWriter ?? createOsEnvWriter({ platform: io.platform, env: io.env });
}

/**
 * Builds the config service for CLI commands from injected env/paths.
 * No files are written until a command mutates config.
 */
export function createCliConfig(io: CliIo, deps: CliDeps): ConfigService {
  const paths = resolveConfigPaths({ env: io.env });
  return createConfigService({
    appHome: paths.appHome,
    env: io.env,
    envWriter: envWriterFor(io, deps),
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
  });
}

/** Actionable message printed when no usable model configuration exists. */
export function configGuidance(): string {
  return [
    '请先完成配置：',
    '  1. 运行 cra2 或 cra2 serve，在浏览器中完成首次引导（onboarding）；',
    '  2. 或运行 cra2 config import 导入旧 ~/.cra/models.json；',
    '  3. 或设置 CRA2_<PROVIDER>_API_KEY（以及可选的 CRA2_MODEL / CRA2_BASE_URL）后重试。',
  ].join('\n');
}

/** Formats an error for stderr with secrets masked (never includes stack traces). */
export function formatErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message : String(error);
  return maskSecretsInText(raw);
}

/** Warns on stderr when settings.json is corrupt and defaults are being used. */
export function warnInvalidSettings(
  io: CliIo,
  result: { valid: boolean; errors: readonly string[] },
): void {
  if (!result.valid) {
    const detail = result.errors.length > 0 ? result.errors.join('; ') : '未知错误';
    io.stderr(`警告：settings.json 无法解析，已回退默认设置：${formatErrorMessage(detail)}\n`);
  }
}
