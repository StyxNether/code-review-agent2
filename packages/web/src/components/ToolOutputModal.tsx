import { useEffect, useId, useRef, type MouseEvent, type ReactNode } from 'react';
import { focusInsideDialog, isTopModal, pushModal, removeModal, trapTabKey } from '../dialog-focus';
import { TOOL_PREVIEW_MAX_CHARS, truncateArtifactPreview } from '../tool-artifact';

export type ToolOutputModalState =
  | { status: 'loading' }
  | { status: 'ready'; content: string; byteLength: number }
  | { status: 'error'; message: string };

export interface ToolOutputModalProps {
  title: string;
  state: ToolOutputModalState;
  downloading?: boolean;
  downloadError?: string;
  onClose(): void;
  onDownload?(): void;
  onRetry?(): void;
}

/**
 * Accessible modal preview for a tool's full output artifact. Renders at most
 * TOOL_PREVIEW_MAX_CHARS characters and never displays server paths.
 *
 * Escape and the Tab focus trap are bound on `document` (capture phase) so they
 * keep working even when a state change removes or disables the focused control
 * (for example the retry button unmounting on loading, or the download button
 * being disabled while downloading) and focus falls back to `document.body`.
 */
export function ToolOutputModal({
  title,
  state,
  downloading = false,
  downloadError,
  onClose,
  onDownload,
  onRetry,
}: ToolOutputModalProps): ReactNode {
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const onCloseRef = useRef(onClose);
  const modalTokenRef = useRef<symbol>(Symbol('tool-output-modal'));
  const titleId = useId();

  useEffect(() => {
    onCloseRef.current = onClose;
  }, [onClose]);

  // Initial focus + restore focus to the trigger on unmount.
  useEffect(() => {
    const previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    const dialog = dialogRef.current;
    if (dialog !== null) {
      focusInsideDialog(dialog);
    }
    return () => {
      previous?.focus?.();
    };
  }, []);

  // Recover focus when the previously focused control disappears or becomes
  // disabled after a state transition.
  useEffect(() => {
    const dialog = dialogRef.current;
    if (dialog === null) {
      return;
    }
    const active = document.activeElement;
    if (active instanceof Node && dialog.contains(active)) {
      return;
    }
    focusInsideDialog(dialog);
  }, [state.status, downloading]);

  // Document-level Escape + focus trap so focus on body cannot bypass them.
  useEffect(() => {
    const token = modalTokenRef.current;
    pushModal(token);
    const handleKeyDown = (event: KeyboardEvent): void => {
      if (!isTopModal(token)) {
        return;
      }
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        onCloseRef.current();
        return;
      }
      if (event.key !== 'Tab') {
        return;
      }
      const dialog = dialogRef.current;
      if (dialog === null) {
        return;
      }
      trapTabKey(event, dialog);
    };
    document.addEventListener('keydown', handleKeyDown, true);
    return () => {
      document.removeEventListener('keydown', handleKeyDown, true);
      removeModal(token);
    };
  }, []);

  function handleBackdropMouseDown(event: MouseEvent<HTMLDivElement>): void {
    if (event.target === event.currentTarget) {
      onClose();
    }
  }

  const preview = state.status === 'ready' ? truncateArtifactPreview(state.content) : undefined;

  return (
    <div
      className="modal-backdrop"
      data-testid="tool-output-modal"
      onMouseDown={handleBackdropMouseDown}
    >
      <div
        className="modal tool-output-modal"
        role="dialog"
        aria-modal="true"
        aria-labelledby={titleId}
        data-testid="tool-output-dialog"
        ref={dialogRef}
        tabIndex={-1}
      >
        <div className="modal-head">
          <h2 id={titleId}>完整输出 · {title}</h2>
          <div className="tool-output-actions">
            {state.status === 'ready' && onDownload !== undefined && (
              <button
                type="button"
                className="btn small"
                data-testid="tool-output-download"
                disabled={downloading}
                onClick={onDownload}
              >
                {downloading ? '下载中…' : '下载'}
              </button>
            )}
            <button
              type="button"
              className="btn small"
              data-testid="tool-output-close"
              data-autofocus=""
              aria-label="关闭完整输出"
              onClick={onClose}
            >
              关闭
            </button>
          </div>
        </div>

        {state.status === 'loading' && (
          <div className="muted tool-output-loading" role="status" data-testid="tool-output-loading">
            正在加载完整输出…
          </div>
        )}

        {state.status === 'error' && (
          <div className="tool-output-error-box">
            <div className="alert error" role="alert" data-testid="tool-output-error">
              {state.message}
            </div>
            {onRetry !== undefined && (
              <button
                type="button"
                className="btn small"
                data-testid="tool-output-retry"
                onClick={onRetry}
              >
                重试
              </button>
            )}
          </div>
        )}

        {state.status === 'ready' && preview !== undefined && (
          <>
            {preview.truncated && (
              <div className="hint" data-testid="tool-output-truncated">
                内容较长，仅预览前 {TOOL_PREVIEW_MAX_CHARS} 字符（共 {preview.totalChars} 字符 /{' '}
                {state.byteLength} 字节）；请下载查看完整内容。
              </div>
            )}
            <pre className="tool-output-full" data-testid="tool-output-content">{preview.text}</pre>
            {preview.truncated && <div className="hint">…（预览已截断）</div>}
          </>
        )}

        {downloadError !== undefined && downloadError !== '' && (
          <div className="alert error" role="alert" data-testid="tool-output-download-error">
            {downloadError}
          </div>
        )}
      </div>
    </div>
  );
}
