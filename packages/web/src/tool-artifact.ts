import { ApiClientError } from './api';
import type { ToolEventView } from './state';

/** Characters rendered in the preview modal before switching to a download hint. */
export const TOOL_PREVIEW_MAX_CHARS = 50_000;

export interface ArtifactPreview {
  text: string;
  truncated: boolean;
  totalChars: number;
}

/**
 * True when a completed tool event carries a spilled full-output artifact.
 * Only the marker's presence is used; the server path itself is never rendered.
 */
export function hasFullOutputArtifact(
  event: Pick<ToolEventView, 'status' | 'fullOutputPath'> | undefined,
): boolean {
  if (event === undefined || event.status !== 'completed') {
    return false;
  }
  return typeof event.fullOutputPath === 'string' && event.fullOutputPath !== '';
}

/** Bounds the preview text so a huge artifact never floods the DOM. */
export function truncateArtifactPreview(
  content: string,
  maxChars: number = TOOL_PREVIEW_MAX_CHARS,
): ArtifactPreview {
  const limit = Math.max(0, Math.floor(maxChars));
  if (content.length <= limit) {
    return { text: content, truncated: false, totalChars: content.length };
  }
  let end = limit;
  if (end > 0) {
    const last = content.charCodeAt(end - 1);
    // Avoid cutting a surrogate pair in half.
    if (last >= 0xd800 && last <= 0xdbff) {
      end -= 1;
    }
  }
  return { text: content.slice(0, end), truncated: true, totalChars: content.length };
}

const SAFE_ARTIFACT_ID = /^[A-Za-z0-9_-]{1,120}$/;

/**
 * True only when the tool call id matches the exact artifact whitelist and the
 * writer's `safeFileSegment` passes it through unchanged (no leading/trailing
 * underscore that the writer trims). Other ids may have spilled an artifact
 * under a different name, so the endpoint cannot address them.
 */
export function isPreviewableToolArtifactId(toolCallId: string): boolean {
  return (
    SAFE_ARTIFACT_ID.test(toolCallId) &&
    !toolCallId.startsWith('_') &&
    !toolCallId.endsWith('_')
  );
}

/** Safe download filename derived from the whitelisted tool call id. */
export function toolArtifactFilename(toolCallId: string): string {
  if (isPreviewableToolArtifactId(toolCallId)) {
    return `${toolCallId}.txt`;
  }
  const cleaned = toolCallId
    .replace(/[^A-Za-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 120);
  return `${cleaned === '' ? 'tool-output' : cleaned}.txt`;
}

// Only app-authored status lines whose value looks like an absolute path are
// rewritten, and only for the tool that emits them, so ordinary file content
// or command output containing these words is left untouched.
const ABSOLUTE_PATH_PREFIX = String.raw`(?:[A-Za-z]:[\\/]|\\\\|\/)`;
const FULL_OUTPUT_PATH_LINE = new RegExp(
  String.raw`完整输出已落盘[：:]\s*${ABSOLUTE_PATH_PREFIX}[^\r\n]*`,
  'g',
);
const PATCH_JOURNAL_PATH_LINE = new RegExp(
  String.raw`恢复日志[：:]\s*${ABSOLUTE_PATH_PREFIX}[^\r\n]*`,
  'g',
);

/**
 * Replaces app-authored artifact status lines (which embed the server's
 * absolute data path) inside tool result previews with neutral hints.
 */
export function sanitizeToolOutputText(text: string, tool: string): string {
  if (tool === 'run_command') {
    return text.replace(FULL_OUTPUT_PATH_LINE, '完整输出已落盘（服务器路径已隐藏）');
  }
  if (tool === 'apply_patch') {
    return text.replace(PATCH_JOURNAL_PATH_LINE, '恢复日志已保存（服务器路径已隐藏）');
  }
  return text;
}

/** Readable error message for artifact preview/download failures. */
export function toolArtifactErrorMessage(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  if (error instanceof Error && error.message !== '') {
    return error.message;
  }
  return '完整输出加载失败，请稍后重试';
}
