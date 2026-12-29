import { existsSync, realpathSync, rmSync } from 'node:fs';
import path from 'node:path';
import {
  ServerLockError,
  acquireServerLock,
  getRunningServer,
  readServerLock,
  serverLockPath,
} from '@cra2/server';
import { flagSet, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliIo } from '../io.js';
import { createCliConfig, formatErrorMessage } from '../services.js';

export const UNINSTALL_HELP = `用法：cra2 uninstall

分级确认卸载（仅交互式终端；v1 不提供静默 --yes）：
  1. 列出将清理的数据目录（CRA2_HOME 或 ~/.cra2）与 env-vars.json 登记的环境变量；
     明确不会触碰工作区/仓库/源码/未登记环境变量。首问“继续卸载？”默认 N。
  2. 确认删除数据目录（数据库、artifacts、记忆镜像、配置）默认 Y。
  3. 若存在已登记环境变量：列出并确认清除，默认 N。
若检测到 cra2 服务仍在运行，将拒绝卸载并提示先停止服务（退出码 2）。
安全护栏：拒绝数据目录等于/包含当前工作目录、用户主目录、文件系统根目录，
或指向 Git 仓库、符号链接/联接点；只清理 env-vars.json 中登记且以
CRA2_ 开头的环境变量；不会触碰工作区/仓库/源码/未登记环境变量。
非交互/无 TTY 环境拒绝执行并退出 2。`;

function normalizeForCompare(target: string, platform: NodeJS.Platform): string {
  const resolved = path.resolve(target);
  return platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/** True when `target` equals `base` or lies inside `base`. */
function isSameOrInside(base: string, target: string, platform: NodeJS.Platform): boolean {
  const relative = path.relative(normalizeForCompare(base, platform), normalizeForCompare(target, platform));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

/**
 * Resolves and validates the data directory before any destructive action.
 * Refuses roots, the current working directory (or its ancestors), the user
 * home (or its ancestors), Git repositories, and symlink/junction targets so
 * uninstall can never delete a workspace/repository or follow a link elsewhere.
 */
function resolveSafeDataDir(io: CliIo, dataDir: string): string {
  const lexical = path.resolve(dataDir);
  if (path.parse(lexical).root === lexical) {
    throw new CliError(`拒绝操作：数据目录解析为文件系统根目录（${lexical}），不会执行卸载。`, 2);
  }
  let real = lexical;
  if (existsSync(lexical)) {
    try {
      real = realpathSync.native(lexical);
    } catch (error) {
      throw new CliError(
        `拒绝操作：无法解析数据目录真实路径（${lexical}）：${formatErrorMessage(error)}`,
        2,
      );
    }
  }
  if (normalizeForCompare(lexical, io.platform) !== normalizeForCompare(real, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录是符号链接/联接点（${lexical} -> ${real}）；为避免误删目标目录，请直接指定真实数据目录后重试。`,
      2,
    );
  }
  const target = real;
  if (isSameOrInside(target, io.cwd, io.platform)) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）等于或包含当前工作目录（${io.cwd}）；不会删除工作区/仓库目录。`,
      2,
    );
  }
  const homeRaw = io.env.HOME ?? io.env.USERPROFILE;
  if (homeRaw !== undefined && homeRaw.trim() !== '') {
    const home = path.resolve(homeRaw);
    if (isSameOrInside(target, home, io.platform)) {
      throw new CliError(
        `拒绝操作：数据目录（${target}）等于或包含用户主目录（${home}）；不会删除主目录。`,
        2,
      );
    }
  }
  if (existsSync(path.join(target, '.git'))) {
    throw new CliError(
      `拒绝操作：数据目录（${target}）看起来是 Git 仓库（存在 .git）；不会删除仓库目录。`,
      2,
    );
  }
  return target;
}

/** Interactive tiered uninstall per Design §14.1 (only data dir + registered env vars). */
export async function runUninstall(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const parsed = parseCommandArgs(argv, [{ name: 'help', alias: 'h' }]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${UNINSTALL_HELP}\n`);
    return 0;
  }
  if (parsed.positionals.length > 0) {
    throw new CliUsageError(`uninstall 不接受位置参数：${parsed.positionals.join(' ')}`);
  }
  const config = createCliConfig(io, deps);
  const appHome = config.paths.appHome;
  const dataDir = resolveSafeDataDir(io, config.paths.dataDir);
  const dataDirExistedBefore = existsSync(dataDir);
  const running = getRunningServer(appHome);
  if (running !== undefined) {
    io.stderr(
      `检测到 cra2 服务正在运行（pid ${String(running.pid)}，端口 ${String(running.port)}）；拒绝卸载。\n请先停止服务（在 cra2 serve 终端按 Ctrl+C，或结束该进程）后重试。\n`,
    );
    return 2;
  }
  const lockPath = serverLockPath(appHome);
  if (existsSync(lockPath) && readServerLock(appHome) === undefined) {
    io.stderr(
      `检测到无法解析的服务锁文件（${lockPath}）；请确认没有 cra2 服务正在运行后手动删除该文件再重试。\n`,
    );
    return 2;
  }
  if (!io.isTTY) {
    io.stderr(
      'cra2 uninstall 需要交互式终端确认（v1 不提供 --yes）；当前环境非 TTY，已拒绝执行，未删除任何内容。\n',
    );
    return 2;
  }

  const envRegistry = config.readEnvVars();
  const envValid = envRegistry.valid;
  const prefix = `${config.envPrefix}_`;
  const registeredNames = envRegistry.entries.map((entry) => entry.name);
  // Design §14.1: only CRA2_* variables registered in env-vars.json may be cleared.
  const envNames = registeredNames.filter((name) => name.startsWith(prefix));
  const outOfScopeNames = registeredNames.filter((name) => !name.startsWith(prefix));

  io.stdout('即将检查并清理以下本程序内容（数据目录解析结果）：\n');
  io.stdout(`  数据目录：${dataDir}${dataDirExistedBefore ? '' : '（当前不存在）'}\n`);
  const children = [
    path.join(dataDir, 'db.sqlite'),
    path.join(dataDir, 'db.sqlite-wal'),
    path.join(dataDir, 'db.sqlite-shm'),
    path.join(dataDir, 'artifacts'),
    path.join(dataDir, 'memory'),
    path.join(dataDir, 'models.json'),
    path.join(dataDir, 'settings.json'),
    path.join(dataDir, 'env-vars.json'),
    path.join(dataDir, 'server.lock'),
  ];
  for (const child of children) {
    io.stdout(`    - ${child}\n`);
  }
  io.stdout('  （数据目录内全部内容——数据库及 WAL/SHM、artifacts、记忆镜像、配置及 .bak 备份——将被递归删除）\n');
  if (!envValid) {
    io.stdout(`  注意：env-vars.json 无法解析（${formatErrorMessage(envRegistry.errors.join('; '))}），不会清除任何环境变量。\n`);
  } else {
    if (outOfScopeNames.length > 0) {
      io.stdout(
        `  注意：env-vars.json 中以下登记项不是 ${prefix} 前缀变量，按策略不会清除：${outOfScopeNames.join(', ')}\n`,
      );
    }
    if (envNames.length > 0) {
      io.stdout(`  env-vars.json 登记的待清除环境变量（仅 ${prefix}*，未登记变量绝不修改）：\n`);
      for (const name of envNames) {
        io.stdout(`    - ${name}\n`);
      }
    } else {
      io.stdout('  env-vars.json 登记的可清除环境变量：无\n');
    }
  }
  io.stdout('  不会触碰：任何工作区/仓库目录、源码文件、未登记的环境变量。\n\n');

  const proceed = await io.confirm('继续卸载？', false);
  if (!proceed) {
    io.stdout('已取消卸载，未删除任何内容。\n');
    return 0;
  }
  const deleteData = await io.confirm(
    '确认删除数据目录（含数据库、artifacts、记忆镜像、配置）？',
    true,
  );
  if (!deleteData) {
    io.stdout('已中止卸载，未删除任何内容。\n');
    return 0;
  }

  let clearEnv = false;
  if (envValid && envNames.length > 0) {
    clearEnv = await io.confirm('确认清除以上已登记的环境变量？', false);
  }

  // Acquire the data-directory lock only after all confirmations, right before
  // mutations: any server starting during the prompts now fails to lock, and
  // an already-running server makes this acquire fail. This closes the window
  // between the early check and destructive operations.
  let lock;
  try {
    lock = acquireServerLock({ appHome, host: 'uninstall', port: 0 });
  } catch (error) {
    if (error instanceof ServerLockError) {
      io.stderr(
        `检测到 cra2 服务正在运行（pid ${String(error.lock.pid)}，端口 ${String(error.lock.port)}）；拒绝卸载，未删除任何内容。\n请先停止服务后重试。\n`,
      );
      return 2;
    }
    throw new CliError(`无法锁定数据目录以执行卸载：${formatErrorMessage(error)}`, 2);
  }

  try {
    const removedEnv: string[] = [];
    const keptEnv: string[] = [];
    const envFailures: string[] = [];
    if (clearEnv) {
      for (const name of envNames) {
        try {
          const removed = await config.removeRegisteredEnvVar(name);
          if (removed) {
            removedEnv.push(name);
          } else {
            keptEnv.push(name);
          }
        } catch (error) {
          envFailures.push(`${name}：${formatErrorMessage(error)}`);
          keptEnv.push(name);
        }
      }
    } else {
      keptEnv.push(...envNames);
    }

    if (envFailures.length > 0) {
      io.stderr(`部分环境变量清除失败：${envFailures.join('；')}\n`);
      io.stdout('\n卸载摘要：\n');
      io.stdout(`  数据目录：未删除（保留 ${dataDir} 及 env-vars.json 以便修复后重试）\n`);
      io.stdout(`  已清除环境变量：${removedEnv.length > 0 ? removedEnv.join(', ') : '无'}\n`);
      io.stdout(`  保留环境变量：${keptEnv.length > 0 ? keptEnv.join(', ') : '无'}\n`);
      io.stdout('  未触碰：工作区/仓库目录、源码文件、未登记的环境变量\n');
      return 1;
    }

    try {
      rmSync(dataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
      if (existsSync(dataDir)) {
        throw new Error('删除后数据目录仍然存在');
      }
    } catch (error) {
      io.stderr(`错误：删除数据目录失败：${formatErrorMessage(error)}\n`);
      return 1;
    }

    io.stdout('\n卸载摘要：\n');
    if (dataDirExistedBefore) {
      io.stdout(`  数据目录：已删除（${dataDir}）\n`);
    } else {
      io.stdout(`  数据目录：原本不存在，无需删除（${dataDir}）\n`);
    }
    if (envNames.length === 0 || !envValid) {
      io.stdout('  环境变量：未清除（无已登记项或登记文件无效）\n');
    } else {
      io.stdout(`  已清除环境变量：${removedEnv.length > 0 ? removedEnv.join(', ') : '无'}\n`);
      io.stdout(`  保留环境变量：${keptEnv.length > 0 ? keptEnv.join(', ') : '无'}\n`);
    }
    io.stdout('  未触碰：工作区/仓库目录、源码文件、未登记的环境变量\n');
    return 0;
  } finally {
    lock.release();
  }
}
