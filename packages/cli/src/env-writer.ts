import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import {
  mkdirSync,
  readFileSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import type { EnvVarWriterPort } from '@cra2/core';
import { EnvVarNameSchema } from '@cra2/protocol';

const POSIX_BEGIN = '# >>> cra2 managed env >>>';
const POSIX_END = '# <<< cra2 managed env <<<';
const POSIX_EXPORT_RE = /^export ([A-Za-z_][A-Za-z0-9_]*)='(.*)'$/;

export type CommandExecutor = (file: string, args: readonly string[]) => void;

export interface OsEnvWriterOptions {
  platform?: NodeJS.Platform;
  env?: Record<string, string | undefined>;
  /** Override the home directory used to locate the POSIX shell profile. */
  homeDir?: string;
  /** Explicit POSIX profile path (tests / custom shells). */
  profilePath?: string;
  /** Injected command runner for Windows registry-backed user variables (tests). */
  exec?: CommandExecutor;
}

export interface PosixEnvWriterOptions {
  profilePath: string;
}

function validateName(name: string): void {
  if (!EnvVarNameSchema.safeParse(name).success) {
    throw new Error(`环境变量名不合法：${name}`);
  }
}

function defaultExec(file: string, args: readonly string[]): void {
  try {
    execFileSync(file, [...args], { stdio: ['ignore', 'ignore', 'ignore'], windowsHide: true });
  } catch (error) {
    const status =
      typeof (error as { status?: unknown }).status === 'number'
        ? String((error as { status: number }).status)
        : '未知';
    // Never include the command line or captured stderr: it may contain the API key.
    throw new Error(`无法执行系统环境变量更新命令（退出状态：${status}）`);
  }
}

function quotePs(value: string): string {
  return value.replace(/'/g, "''");
}

function createWindowsEnvWriter(exec: CommandExecutor): EnvVarWriterPort {
  function runScript(script: string): void {
    exec('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script]);
  }
  return {
    set(name, value) {
      validateName(name);
      if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
        throw new Error('环境变量值不能包含换行或空字符');
      }
      runScript(
        `[Environment]::SetEnvironmentVariable('${quotePs(name)}', '${quotePs(value)}', 'User')`,
      );
    },
    remove(name) {
      validateName(name);
      runScript(`[Environment]::SetEnvironmentVariable('${quotePs(name)}', $null, 'User')`);
    },
  };
}

function escapePosixValue(value: string): string {
  return value.replace(/'/g, `'\\''`);
}

function unescapePosixValue(encoded: string): string {
  return encoded.replace(/'\\''/g, "'");
}

interface ManagedEnvLine {
  name: string;
  value: string;
}

function parseManagedLines(lines: readonly string[]): ManagedEnvLine[] {
  const entries: ManagedEnvLine[] = [];
  for (const line of lines) {
    const match = POSIX_EXPORT_RE.exec(line);
    if (match?.[1] !== undefined && match[2] !== undefined) {
      entries.push({ name: match[1], value: unescapePosixValue(match[2]) });
    }
  }
  return entries;
}

function renderManagedBlock(entries: readonly ManagedEnvLine[]): string[] {
  return [
    POSIX_BEGIN,
    ...entries.map((entry) => `export ${entry.name}='${escapePosixValue(entry.value)}'`),
    POSIX_END,
  ];
}

function readTextFile(file: string): string | undefined {
  try {
    return readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
}

/**
 * Writes via a same-directory temp file + rename so a crash cannot truncate the
 * user's shell profile. New profiles are created with 0600 because they may
 * hold a plaintext API key; existing files keep their permission bits.
 */
function writeProfileAtomic(file: string, content: string): void {
  mkdirSync(path.dirname(file), { recursive: true });
  let mode = 0o600;
  try {
    mode = statSync(file).mode & 0o777;
  } catch {
    // New file: use the restrictive default mode.
  }
  const temp = `${file}.cra2-tmp-${String(process.pid)}-${randomBytes(4).toString('hex')}`;
  try {
    writeFileSync(temp, content, { encoding: 'utf8', mode });
    renameSync(temp, file);
  } catch (error) {
    try {
      rmSync(temp, { force: true });
    } catch {
      // Best-effort temp cleanup.
    }
    throw error;
  }
}

interface ProfileState {
  lines: string[];
  eol: string;
  blockFound: boolean;
  entries: ManagedEnvLine[];
}

function readProfileState(profilePath: string): ProfileState {
  const existing = readTextFile(profilePath) ?? '';
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = existing === '' ? [] : existing.split(/\r\n|\r|\n/);
  const start = lines.findIndex((line) => line.trim() === POSIX_BEGIN);
  const end =
    start === -1 ? -1 : lines.findIndex((line, index) => index > start && line.trim() === POSIX_END);
  if (start === -1 || end === -1) {
    return { lines, eol, blockFound: false, entries: [] };
  }
  return {
    lines,
    eol,
    blockFound: true,
    entries: parseManagedLines(lines.slice(start + 1, end)),
  };
}

function persistProfile(
  profilePath: string,
  original: ProfileState,
  entries: readonly ManagedEnvLine[],
): void {
  if (!original.blockFound) {
    if (entries.length === 0) {
      return;
    }
    const base = [...original.lines];
    if (base.length > 0 && base[base.length - 1] !== '') {
      base.push('');
    }
    const next = [...base, ...renderManagedBlock(entries), ''];
    writeProfileAtomic(profilePath, next.join(original.eol));
    return;
  }
  const start = original.lines.findIndex((line) => line.trim() === POSIX_BEGIN);
  const end = original.lines.findIndex((line, index) => index > start && line.trim() === POSIX_END);
  const before = original.lines.slice(0, start);
  const after = original.lines.slice(end + 1);
  const next =
    entries.length === 0
      ? [...before, ...after]
      : [...before, ...renderManagedBlock(entries), ...after];
  writeProfileAtomic(profilePath, next.join(original.eol));
}

/**
 * Updates a managed `export NAME='value'` block inside the shell profile. Only
 * lines between the marker comments are ever rewritten; user content outside
 * the block, line endings and file permissions are preserved.
 */
export function createPosixEnvWriter(options: PosixEnvWriterOptions): EnvVarWriterPort {
  const profilePath = options.profilePath;
  return {
    set(name, value) {
      validateName(name);
      if (value.includes('\n') || value.includes('\r') || value.includes('\0')) {
        throw new Error('环境变量值不能包含换行或空字符');
      }
      const current = readProfileState(profilePath);
      const entries = current.entries.filter((entry) => entry.name !== name);
      entries.push({ name, value });
      persistProfile(profilePath, current, entries);
    },
    remove(name) {
      validateName(name);
      const current = readProfileState(profilePath);
      if (!current.blockFound) {
        throw new Error(
          `未在 ${profilePath} 中找到 cra2 托管环境变量块，无法确认已清除 ${name}；请检查 shell 配置或手动移除。`,
        );
      }
      if (!current.entries.some((entry) => entry.name === name)) {
        throw new Error(
          `未在 ${profilePath} 的托管环境变量块中找到 ${name}，未做修改；请检查 shell 配置或手动移除。`,
        );
      }
      const entries = current.entries.filter((entry) => entry.name !== name);
      persistProfile(profilePath, current, entries);
    },
  };
}

function resolvePosixProfilePath(options: OsEnvWriterOptions): string {
  if (options.profilePath !== undefined && options.profilePath.trim() !== '') {
    return path.resolve(options.profilePath);
  }
  const env = options.env ?? {};
  const homeRaw = options.homeDir ?? env.HOME ?? env.USERPROFILE;
  if (homeRaw === undefined || homeRaw.trim() === '') {
    throw new Error('无法确定用户主目录：请设置 HOME 或传入 homeDir。');
  }
  const home = path.resolve(homeRaw);
  const shell = (env.SHELL ?? '').toLowerCase();
  if (shell.includes('zsh')) {
    return path.join(home, '.zshrc');
  }
  if (shell.includes('bash')) {
    return path.join(home, '.bashrc');
  }
  return path.join(home, '.profile');
}

/**
 * OS-level persistence for env-stored API keys: Windows user variables via
 * PowerShell `[Environment]::SetEnvironmentVariable`; POSIX via a managed block
 * in the user's shell profile (takes effect in new terminals). The POSIX
 * profile path is resolved lazily on write/remove so read-only commands do not
 * require HOME when CRA2_HOME is set.
 */
export function createOsEnvWriter(options: OsEnvWriterOptions = {}): EnvVarWriterPort {
  const platform = options.platform ?? process.platform;
  if (platform === 'win32') {
    return createWindowsEnvWriter(options.exec ?? defaultExec);
  }
  return {
    set(name, value) {
      void createPosixEnvWriter({ profilePath: resolvePosixProfilePath(options) }).set(name, value);
    },
    remove(name) {
      void createPosixEnvWriter({ profilePath: resolvePosixProfilePath(options) }).remove(name);
    },
  };
}
