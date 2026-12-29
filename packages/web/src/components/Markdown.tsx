import { isValidElement, type ReactNode } from 'react';
import rehypeSanitize from 'rehype-sanitize';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';

function safeHref(href: string | undefined): string | undefined {
  if (href === undefined) {
    return undefined;
  }
  const trimmed = href.trim();
  if (/^(https?:|mailto:|\/|#)/i.test(trimmed)) {
    return trimmed;
  }
  return undefined;
}

function renderLink(href: string | undefined, children: ReactNode): ReactNode {
  const safe = safeHref(href);
  if (safe === undefined) {
    return <span>{children}</span>;
  }
  return (
    <a href={safe} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return node.map((child) => textOf(child)).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return '';
}

function renderCode(className: string | undefined, children: ReactNode): ReactNode {
  const text = textOf(children);
  const language =
    typeof className === 'string' && className.startsWith('language-')
      ? className.slice('language-'.length)
      : '';
  const isBlock = language !== '' || text.includes('\n');
  if (!isBlock) {
    return <code className={className}>{children}</code>;
  }
  const lines = text.replace(/\n$/, '').split('\n');
  return (
    <code className={`code-block-code${language !== '' ? ` language-${language}` : ''}`} data-lang={language}>
      {lines.map((line, index) => (
        <span className="code-line" key={`${String(index)}-${line.slice(0, 16)}`}>
          <span className="code-line-no" aria-hidden="true">
            {index + 1}
          </span>
          <span className="code-line-text">{line === '' ? ' ' : line}</span>
        </span>
      ))}
    </code>
  );
}

/**
 * Safe Markdown renderer: react-markdown outputs React elements (never raw
 * HTML / dangerouslySetInnerHTML); rehype-sanitize strips unsafe markup and
 * links are filtered to http(s)/mailto/relative targets. Fenced code blocks
 * render with per-line numbers.
 */
export function Markdown({ content }: { content: string }): ReactNode {
  return (
    <div className="markdown">
      <ReactMarkdown
        remarkPlugins={[remarkGfm]}
        rehypePlugins={[rehypeSanitize]}
        components={{
          a: ({ href, children }) => renderLink(href, children),
          pre: ({ children }) => <pre className="code-block">{children}</pre>,
          code: ({ className, children }) => renderCode(className, children),
        }}
      >
        {content}
      </ReactMarkdown>
    </div>
  );
}
