import type { ReactNode } from 'react';
import { fileLinkDescription, type FileLinkTarget } from '../file-links';

export interface FileLinkButtonProps {
  /** Visible inline code text (exact source span from Markdown/finding). */
  text: string;
  target: FileLinkTarget;
  source: 'chat' | 'review';
  onOpen(target: FileLinkTarget): void;
  className?: string;
}

/**
 * Keyboard-accessible file link rendered as a button (no href, so no protocol
 * or external-navigation risk). Carries data attributes for tests/assistive
 * tooling and a descriptive aria-label including the target line range.
 */
export function FileLinkButton({ text, target, source, onOpen, className }: FileLinkButtonProps): ReactNode {
  const description = fileLinkDescription(target);
  const classes = className === undefined ? 'file-link' : `file-link ${className}`;
  return (
    <button
      type="button"
      className={classes}
      data-testid="file-link"
      data-link-source={source}
      data-file-path={target.path}
      {...(target.line !== undefined ? { 'data-line': String(target.line) } : {})}
      {...(target.endLine !== undefined ? { 'data-end-line': String(target.endLine) } : {})}
      aria-label={description}
      title={description}
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onOpen(target);
      }}
    >
      <code>{text}</code>
    </button>
  );
}
