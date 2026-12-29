import { mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import {
  createContextManager,
  createSessionService,
  createStorage,
  type SessionExportData,
  type SessionRecord,
} from '@cra2/core';
import type { UsageSummary } from '@cra2/protocol';
import { flagSet, optionValue, parseCommandArgs } from '../args.js';
import type { CliDeps } from '../deps.js';
import { CliError, CliUsageError } from '../errors.js';
import type { CliIo } from '../io.js';
import {
  activeServer,
  createCliConfig,
  formatErrorMessage,
  warnInvalidSettings,
} from '../services.js';

export const SESSIONS_HELP = `用法：cra2 sessions [子命令]

子命令：
  list [--all] [--json]               列出会话（默认不显示归档；按更新时间倒序）
  show <sessionId> [--json]           查看会话摘要（--json 输出完整导出数据）
  export <sessionId> [--json] [--format md|json] [-o|--out <file>]
                                      导出会话 Markdown 或 JSON
  delete <sessionId> [--yes]          删除会话（交互确认，默认 N；--yes 跳过确认）
  -h, --help                          显示本帮助

未指定子命令时等同于 list。`;

interface SessionCliResources {
  storage: ReturnType<typeof createStorage>;
  service: ReturnType<typeof createSessionService>;
  appHome: string;
  close(): void;
}

function openSessions(io: CliIo, deps: CliDeps): SessionCliResources {
  const config = createCliConfig(io, deps);
  // Never run startup recovery against a database owned by a live server:
  // it would mark active runs interrupted and cancel pending approvals.
  const serverRunning = activeServer(config.paths.appHome) !== undefined;
  const storage = createStorage({
    dataDir: config.paths.dataDir,
    ...(serverRunning ? { recoverOnOpen: false } : {}),
    ...(deps.clock !== undefined ? { clock: deps.clock } : {}),
  });
  try {
    const settingsResult = config.readSettings();
    warnInvalidSettings(io, settingsResult);
    const settings = settingsResult.settings;
    const maxContextTokens = config.getMaxContextTokens();
    const context = createContextManager({
      database: storage.database,
      sessions: storage.sessions,
      maxContextTokens,
      modelBudget: (modelRef) => config.getModelBudget(modelRef),
      compactionThreshold: settings.compaction.threshold,
    });
    const service = createSessionService({
      database: storage.database,
      sessions: storage.sessions,
      snapshots: storage.snapshots,
      context,
      reviews: storage.reviews,
      clock: storage.database.clock,
    });
    return { storage, service, appHome: config.paths.appHome, close: () => storage.close() };
  } catch (error) {
    storage.close();
    throw error;
  }
}

function formatUsage(usage: UsageSummary): string {
  const cache =
    usage.cachedTokens === undefined
      ? '未知'
      : usage.cacheHitRate !== undefined
        ? `${String(usage.cachedTokens)}（${(usage.cacheHitRate * 100).toFixed(1)}%）`
        : String(usage.cachedTokens);
  return `调用 ${String(usage.calls)} 次，输入 ${String(usage.inputTokens)}，输出 ${String(usage.outputTokens)}，缓存命中 ${cache}`;
}

function snippet(text: string, max = 160): string {
  const single = text.replace(/\s+/g, ' ').trim();
  return single.length > max ? `${single.slice(0, max)}…` : single;
}

function sessionSummaryRow(record: SessionRecord): Record<string, unknown> {
  return {
    id: record.id,
    title: record.title,
    modelRef: record.modelRef,
    permissionMode: record.permissionMode,
    status: record.status,
    archived: record.archived,
    ...(record.workspaceId !== undefined ? { workspaceId: record.workspaceId } : {}),
    createdAt: record.createdAt,
    updatedAt: record.updatedAt,
  };
}

function printList(io: CliIo, records: readonly SessionRecord[], json: boolean): void {
  if (json) {
    io.stdout(`${JSON.stringify(records.map(sessionSummaryRow), null, 2)}\n`);
    return;
  }
  if (records.length === 0) {
    io.stdout('（暂无会话）\n');
    return;
  }
  io.stdout('ID\t标题\t模型\t权限\t状态\t更新时间\n');
  for (const record of records) {
    io.stdout(
      `${record.id}\t${record.title || '（未命名）'}\t${record.modelRef}\t${record.permissionMode}\t${record.archived ? 'archived' : record.status}\t${record.updatedAt}\n`,
    );
  }
}

function renderShowText(data: SessionExportData): string {
  const lines: string[] = [];
  const session = data.session;
  lines.push(`会话：${session.id}`);
  lines.push(`标题：${session.title || '（未命名）'}`);
  lines.push(
    `模型：${session.modelRef}；权限模式：${session.permissionMode}；状态：${session.status}${session.archived ? '（已归档）' : ''}`,
  );
  lines.push(`工作区：${session.workspaceId ?? '（未绑定）'}`);
  lines.push(`创建：${session.createdAt}；更新：${session.updatedAt}；上下文 epoch：${String(session.contextEpoch)}`);
  lines.push(
    `消息 ${String(data.messages.length)} 条；轮次 ${String(data.turns.length)}；运行 ${String(data.runs.length)}；审查发现 ${String(data.findings.length)} 条`,
  );
  lines.push(`用量：${formatUsage(data.usage)}`);
  const visibleMessages = data.messages.filter((message) => !message.internal);
  if (visibleMessages.length > 0) {
    lines.push('最近消息：');
    for (const message of visibleMessages.slice(-5)) {
      lines.push(`  [${String(message.seq)}] ${message.role}: ${snippet(message.content)}`);
    }
  }
  if (data.findings.length > 0) {
    lines.push('审查发现：');
    for (const finding of data.findings.slice(0, 10)) {
      lines.push(
        `  - [${finding.severity ?? '未知'}] ${finding.location ?? finding.file ?? '<unknown>'}：${snippet(finding.issue ?? '', 120)}`,
      );
    }
  }
  return `${lines.join('\n')}\n`;
}

/** Manages persisted sessions (list/show/export/delete) using core storage. */
export async function runSessions(
  argv: readonly string[],
  io: CliIo,
  deps: CliDeps,
): Promise<number> {
  const first = argv[0];
  if (first === '--help' || first === '-h' || first === 'help') {
    io.stdout(`${SESSIONS_HELP}\n`);
    return 0;
  }
  let sub: 'list' | 'show' | 'export' | 'delete';
  let rest: readonly string[];
  if (first === undefined || first.startsWith('-')) {
    sub = 'list';
    rest = argv;
  } else if (first === 'list' || first === 'show' || first === 'export' || first === 'delete') {
    sub = first;
    rest = argv.slice(1);
  } else {
    throw new CliUsageError(`未知 sessions 子命令：${first}（可用：list、show、export、delete）`);
  }

  if (sub === 'list') {
    const parsed = parseCommandArgs(rest, [
      { name: 'all' },
      { name: 'json' },
      { name: 'help', alias: 'h' },
    ]);
    if (flagSet(parsed, 'help')) {
      io.stdout(`${SESSIONS_HELP}\n`);
      return 0;
    }
    if (parsed.positionals.length > 0) {
      throw new CliUsageError(`list 不接受位置参数：${parsed.positionals.join(' ')}`);
    }
    const resources = openSessions(io, deps);
    try {
      const records = resources.storage.sessions.listSessions({
        includeArchived: flagSet(parsed, 'all'),
      });
      printList(io, records, flagSet(parsed, 'json'));
      return 0;
    } finally {
      resources.close();
    }
  }

  if (sub === 'show') {
    const parsed = parseCommandArgs(rest, [{ name: 'json' }, { name: 'help', alias: 'h' }]);
    if (flagSet(parsed, 'help')) {
      io.stdout(`${SESSIONS_HELP}\n`);
      return 0;
    }
    const id = parsed.positionals[0];
    if (id === undefined || parsed.positionals.length > 1) {
      throw new CliUsageError('用法：cra2 sessions show <sessionId> [--json]');
    }
    const resources = openSessions(io, deps);
    try {
      if (resources.storage.sessions.getSession(id) === undefined) {
        io.stderr(`错误：会话不存在：${id}\n`);
        return 1;
      }
      const data = resources.service.exportSessionData(id);
      if (flagSet(parsed, 'json')) {
        io.stdout(`${JSON.stringify(data, null, 2)}\n`);
      } else {
        io.stdout(renderShowText(data));
      }
      return 0;
    } catch (error) {
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return 1;
    } finally {
      resources.close();
    }
  }

  if (sub === 'export') {
    const parsed = parseCommandArgs(rest, [
      { name: 'json' },
      { name: 'format', takesValue: true },
      { name: 'out', alias: 'o', takesValue: true },
      { name: 'help', alias: 'h' },
    ]);
    if (flagSet(parsed, 'help')) {
      io.stdout(`${SESSIONS_HELP}\n`);
      return 0;
    }
    const id = parsed.positionals[0];
    if (id === undefined || parsed.positionals.length > 1) {
      throw new CliUsageError('用法：cra2 sessions export <sessionId> [--json] [--format md|json] [-o <file>]');
    }
    const formatFlag = optionValue(parsed, 'format');
    if (formatFlag !== undefined && formatFlag !== 'md' && formatFlag !== 'json' && formatFlag !== 'markdown') {
      throw new CliUsageError(`--format 必须是 md 或 json，得到：${formatFlag}`);
    }
    const explicitFormat = formatFlag === undefined ? undefined : formatFlag === 'json' ? 'json' : 'md';
    if (flagSet(parsed, 'json') && explicitFormat === 'md') {
      throw new CliUsageError('--json 与 --format md 不能同时使用');
    }
    const format = explicitFormat ?? (flagSet(parsed, 'json') ? 'json' : 'md');
    const resources = openSessions(io, deps);
    try {
      if (resources.storage.sessions.getSession(id) === undefined) {
        io.stderr(`错误：会话不存在：${id}\n`);
        return 1;
      }
      const exported = resources.service.exportSession(id, format);
      const outPath = optionValue(parsed, 'out');
      if (outPath !== undefined && outPath !== '') {
        const absolute = path.resolve(io.cwd, outPath);
        try {
          mkdirSync(path.dirname(absolute), { recursive: true });
          writeFileSync(absolute, exported, 'utf8');
        } catch (error) {
          throw new CliError(`写入导出文件失败：${formatErrorMessage(error)}`, 2);
        }
      } else {
        io.stdout(exported.endsWith('\n') ? exported : `${exported}\n`);
      }
      return 0;
    } catch (error) {
      if (error instanceof CliError) {
        throw error;
      }
      io.stderr(`错误：${formatErrorMessage(error)}\n`);
      return 1;
    } finally {
      resources.close();
    }
  }

  // delete
  const parsed = parseCommandArgs(rest, [{ name: 'yes' }, { name: 'help', alias: 'h' }]);
  if (flagSet(parsed, 'help')) {
    io.stdout(`${SESSIONS_HELP}\n`);
    return 0;
  }
  const id = parsed.positionals[0];
  if (id === undefined || parsed.positionals.length > 1) {
    throw new CliUsageError('用法：cra2 sessions delete <sessionId> [--yes]');
  }
  const resources = openSessions(io, deps);
  try {
    const session = resources.storage.sessions.getSession(id);
    if (session === undefined) {
      io.stderr(`错误：会话不存在：${id}\n`);
      return 1;
    }
    const running = activeServer(resources.appHome);
    if (running !== undefined) {
      io.stderr(
        `错误：检测到 cra2 服务正在运行（pid ${String(running.pid)}，端口 ${String(running.port)}）；请先停止服务或通过 Web 删除会话。\n`,
      );
      return 2;
    }
    if (resources.storage.sessions.findRunningRun(id) !== undefined) {
      io.stderr('错误：会话存在正在运行的 run，无法删除（请先取消或等待完成）。\n');
      return 2;
    }
    if (!flagSet(parsed, 'yes')) {
      if (!io.isTTY) {
        io.stderr('错误：删除会话需要交互确认（非 TTY 环境请显式使用 --yes）。\n');
        return 2;
      }
      const confirmed = await io.confirm(
        `确认删除会话 ${id}（${session.title || '未命名'}）？`,
        false,
      );
      if (!confirmed) {
        io.stdout('已取消删除。\n');
        return 0;
      }
    }
    await resources.service.deleteSession(id);
    io.stdout(`已删除会话：${id}\n`);
    return 0;
  } catch (error) {
    io.stderr(`错误：${formatErrorMessage(error)}\n`);
    return 1;
  } finally {
    resources.close();
  }
}
