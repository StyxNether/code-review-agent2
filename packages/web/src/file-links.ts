/**
 * Pure helpers for workspace-relative file links (`path`, `path:line`,
 * `path:line-line`) rendered in Markdown inline code and review findings.
 * Kept free of DOM/API dependencies so path safety can be unit tested.
 */
export interface FileLinkTarget {
  readonly path: string;
  readonly line?: number;
  readonly endLine?: number;
}

export interface FileOpenRequest {
  readonly requestId: number;
  readonly workspaceId: string;
  readonly target: FileLinkTarget;
}

export interface LineRange {
  readonly start: number;
  readonly end: number;
}

export interface FileContentLine {
  readonly lineNumber?: number;
  readonly text: string;
}

const LINE_SUFFIX = /^(.*):(\d+)(?:-(\d+))?$/;
const DRIVE_PREFIX = /^[A-Za-z]:/;
const READ_FILE_LINE = /^\s*(\d+) \| (.*)$/;
const MAX_LINK_LENGTH = 1024;

// Bare single-token code like `console.log`, `Math.max`, `process.env` or
// `e.g` must not become links; only common source/config extensions (and a
// small dotfile set) qualify when the text has no `/`.
const FILE_EXTENSIONS: ReadonlySet<string> = new Set([
  'c', 'h', 'ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs', 'json', 'jsonc',
  'md', 'mdx', 'markdown', 'py', 'pyi', 'txt', 'yml', 'yaml', 'toml',
  'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'sql', 'sh', 'bash',
  'zsh', 'ps1', 'bat', 'cmd', 'cpp', 'cc', 'cxx', 'hpp', 'hh', 'hxx', 'java',
  'kt', 'kts', 'go', 'rs', 'rb', 'php', 'cs', 'swift', 'm', 'mm', 'scala',
  'vue', 'svelte', 'astro', 'graphql', 'gql', 'proto', 'lock', 'ini', 'cfg',
  'conf', 'properties', 'gradle', 'csv', 'tsv', 'tex', 'rst', 'adoc', 'mod',
  'sum', 'csproj', 'sln', 'fs', 'fsx', 'lua', 'r', 'pl', 'pm', 'dart', 'ex',
  'exs', 'erl', 'hrl', 'clj', 'cljs', 'edn', 'hs', 'ml', 'mli', 'zig', 'nim',
]);

const DOTFILES: ReadonlySet<string> = new Set(['.env', '.gitignore', '.gitattributes', '.editorconfig']);

function isPathLikeToken(basename: string): boolean {
  if (DOTFILES.has(basename) || basename.startsWith('.env.')) {
    return true;
  }
  const dot = basename.lastIndexOf('.');
  if (dot <= 0) {
    return false;
  }
  const extension = basename.slice(dot + 1).toLowerCase();
  return FILE_EXTENSIONS.has(extension);
}

function positiveLine(value: string | undefined): number | undefined {
  if (value === undefined) {
    return undefined;
  }
  const line = Number(value);
  return Number.isSafeInteger(line) && line >= 1 ? line : undefined;
}

/**
 * Parses inline text into a workspace-relative file target. Returns `null` for
 * non-path text, absolute/drive paths, traversal segments, URLs and invalid
 * line ranges so callers never turn arbitrary text into links.
 */
export function parseFileLink(text: string): FileLinkTarget | null {
  const raw = text.trim();
  if (raw === '' || raw.length > MAX_LINK_LENGTH || /\s/.test(raw)) {
    return null;
  }
  let pathPart = raw;
  let line: number | undefined;
  let endLine: number | undefined;
  const suffix = LINE_SUFFIX.exec(raw);
  if (suffix !== null) {
    pathPart = suffix[1] ?? '';
    line = positiveLine(suffix[2]);
    if (line === undefined) {
      return null;
    }
    if (suffix[3] !== undefined) {
      endLine = positiveLine(suffix[3]);
      if (endLine === undefined || endLine < line) {
        return null;
      }
    }
  }
  if (
    pathPart === '' ||
    DRIVE_PREFIX.test(pathPart) ||
    /^[A-Za-z][A-Za-z0-9+.-]*:/.test(pathPart) ||
    pathPart.includes(':') ||
    pathPart.startsWith('/') ||
    pathPart.startsWith('\\') ||
    /[\u0000-\u001f\u007f]/.test(pathPart)
  ) {
    return null;
  }
  let normalized = pathPart.replace(/\\/g, '/');
  while (normalized.startsWith('./')) {
    normalized = normalized.slice(2);
  }
  if (normalized === '' || normalized.endsWith('/')) {
    return null;
  }
  const segments = normalized.split('/');
  for (const segment of segments) {
    if (segment === '' || segment === '.' || segment === '..') {
      return null;
    }
  }
  const basename = segments[segments.length - 1] ?? '';
  const hasSlash = segments.length > 1;
  if (!hasSlash && !isPathLikeToken(basename)) {
    return null;
  }
  const path = segments.join('/');
  if (line === undefined) {
    return { path };
  }
  return endLine === undefined ? { path, line } : { path, line, endLine };
}

/** Human and screen-reader label for a file link target. */
export function fileLinkDescription(target: FileLinkTarget): string {
  if (target.line === undefined) {
    return `在文件页打开 ${target.path}`;
  }
  if (target.endLine !== undefined && target.endLine !== target.line) {
    return `在文件页打开 ${target.path} 第 ${target.line}-${target.endLine} 行`;
  }
  return `在文件页打开 ${target.path} 第 ${target.line} 行`;
}

type FileWorkspaceFailureReason = 'no_workspaces' | 'no_selection' | 'unknown_workspace';

/** Resolves the workspace context for a file link or explains why it cannot. */
export function resolveFileWorkspace<T extends { readonly id: string }>(
  workspaces: readonly T[],
  workspaceId: string,
):
  | { readonly ok: true; readonly workspace: T }
  | { readonly ok: false; readonly reason: FileWorkspaceFailureReason } {
  if (workspaces.length === 0) {
    return { ok: false, reason: 'no_workspaces' };
  }
  if (workspaceId === '') {
    return { ok: false, reason: 'no_selection' };
  }
  const workspace = workspaces.find((item) => item.id === workspaceId);
  if (workspace === undefined) {
    return { ok: false, reason: 'unknown_workspace' };
  }
  return { ok: true, workspace };
}

/** User-readable message for an unresolved workspace context. */
export function fileWorkspaceErrorMessage(reason: FileWorkspaceFailureReason, filePath: string): string {
  switch (reason) {
    case 'no_workspaces':
      return `尚未添加工作区，无法在文件页打开 ${filePath}`;
    case 'no_selection':
      return `请先选择工作区，无法在文件页打开 ${filePath}`;
    case 'unknown_workspace':
      return `工作区不存在或已被移除，无法在文件页打开 ${filePath}`;
  }
}

/** Splits `read_file` formatted content into metadata and numbered lines. */
export function parseFileContentLines(content: string): FileContentLine[] {
  return content.split(/\r?\n/).map((text) => {
    const match = READ_FILE_LINE.exec(text);
    if (match === null) {
      return { text };
    }
    const lineNumber = Number(match[1]);
    if (!Number.isSafeInteger(lineNumber) || lineNumber < 1) {
      return { text };
    }
    return { lineNumber, text };
  });
}

/** True when a rendered file line falls inside the highlighted target range. */
export function isLineHighlighted(lineNumber: number | undefined, range: LineRange | null): boolean {
  if (lineNumber === undefined || range === null) {
    return false;
  }
  return lineNumber >= range.start && lineNumber <= range.end;
}

export interface PageWindowInfo {
  readonly startLine?: number;
  readonly endLine?: number;
  readonly totalLines?: number;
}

export type TargetHighlightPlan =
  | { readonly kind: 'range'; readonly range: LineRange | null; readonly notice: string | null }
  | { readonly kind: 'refetch'; readonly offset: number }
  | { readonly kind: 'notice'; readonly notice: string };

/**
 * Decides how a loaded read_file window maps to a target line/range: highlight
 * what is on screen, refetch starting at the target line when it is beyond the
 * window, or report an out-of-range/window-clipped range explicitly.
 */
export function planTargetHighlight(
  target: { readonly line?: number; readonly endLine?: number },
  page: PageWindowInfo,
): TargetHighlightPlan {
  const line = target.line;
  if (line === undefined) {
    return { kind: 'range', range: null, notice: null };
  }
  const endLine = target.endLine ?? line;
  const totalLines = page.totalLines;
  if (totalLines !== undefined && line > totalLines) {
    return { kind: 'notice', notice: `目标行 ${String(line)} 超出文件范围（共 ${String(totalLines)} 行）` };
  }
  const pageStart = page.startLine ?? 1;
  const pageEnd = page.endLine ?? totalLines ?? 0;
  if (line < pageStart || line > pageEnd) {
    return { kind: 'refetch', offset: line };
  }
  const clampedEnd = Math.min(endLine, pageEnd);
  const range: LineRange = { start: line, end: Math.max(line, clampedEnd) };
  if (endLine <= pageEnd) {
    return { kind: 'range', range, notice: null };
  }
  if (totalLines !== undefined && endLine > totalLines) {
    return {
      kind: 'range',
      range,
      notice: `目标行范围 ${String(line)}-${String(endLine)} 超出文件范围（共 ${String(totalLines)} 行），已高亮到第 ${String(Math.min(totalLines, pageEnd))} 行`,
    };
  }
  return {
    kind: 'range',
    range,
    notice: `目标行范围 ${String(line)}-${String(endLine)} 超出当前加载窗口（已加载到第 ${String(pageEnd)} 行），已高亮到第 ${String(pageEnd)} 行`,
  };
}
