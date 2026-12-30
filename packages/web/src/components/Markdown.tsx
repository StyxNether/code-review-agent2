import { createContext, isValidElement, memo, useContext, type ReactNode } from 'react';
import bash from 'highlight.js/lib/languages/bash';
import c from 'highlight.js/lib/languages/c';
import cpp from 'highlight.js/lib/languages/cpp';
import css from 'highlight.js/lib/languages/css';
import go from 'highlight.js/lib/languages/go';
import java from 'highlight.js/lib/languages/java';
import javascript from 'highlight.js/lib/languages/javascript';
import json from 'highlight.js/lib/languages/json';
import markdown from 'highlight.js/lib/languages/markdown';
import python from 'highlight.js/lib/languages/python';
import rust from 'highlight.js/lib/languages/rust';
import sql from 'highlight.js/lib/languages/sql';
import typescript from 'highlight.js/lib/languages/typescript';
import xml from 'highlight.js/lib/languages/xml';
import yaml from 'highlight.js/lib/languages/yaml';
import { createLowlight } from 'lowlight';
import rehypeSanitize from 'rehype-sanitize';
import ReactMarkdown from 'react-markdown';
import remarkGfm from 'remark-gfm';
import { parseFileLink, type FileLinkTarget } from '../file-links';
import { createBoundedCache } from '../highlight-cache';
import { FileLinkButton } from './FileLink';

// Only a curated set of grammars is bundled: common web/config languages plus
// the mainstream system languages, avoiding the full highlight.js payload.
const GRAMMARS = {
  bash,
  c,
  cpp,
  css,
  go,
  java,
  javascript,
  json,
  markdown,
  python,
  rust,
  sql,
  typescript,
  xml,
  yaml,
} as const;

type GrammarName = keyof typeof GRAMMARS;

const lowlight = createLowlight(GRAMMARS);

// Fence identifiers are only used for highlighting when they resolve through
// this allowlist; aliases map several common spellings to one grammar. A Map
// keeps prototype keys (constructor/__proto__) from resolving as grammars.
const LANGUAGE_ALIASES: ReadonlyMap<string, GrammarName> = new Map<string, GrammarName>([
  ['js', 'javascript'],
  ['javascript', 'javascript'],
  ['mjs', 'javascript'],
  ['cjs', 'javascript'],
  ['jsx', 'javascript'],
  ['ts', 'typescript'],
  ['typescript', 'typescript'],
  ['mts', 'typescript'],
  ['cts', 'typescript'],
  ['tsx', 'typescript'],
  ['json', 'json'],
  ['jsonc', 'json'],
  ['py', 'python'],
  ['python', 'python'],
  ['sh', 'bash'],
  ['bash', 'bash'],
  ['shell', 'bash'],
  ['zsh', 'bash'],
  ['sql', 'sql'],
  ['yaml', 'yaml'],
  ['yml', 'yaml'],
  ['css', 'css'],
  ['xml', 'xml'],
  ['html', 'xml'],
  ['htm', 'xml'],
  ['svg', 'xml'],
  ['md', 'markdown'],
  ['markdown', 'markdown'],
  ['c', 'c'],
  ['h', 'c'],
  ['cpp', 'cpp'],
  ['c++', 'cpp'],
  ['cc', 'cpp'],
  ['cxx', 'cpp'],
  ['hpp', 'cpp'],
  ['java', 'java'],
  ['go', 'go'],
  ['golang', 'go'],
  ['rust', 'rust'],
  ['rs', 'rust'],
]);

// Language identifiers and grammar class names are filtered to plain tokens
// so fence info can never smuggle extra classes or attributes.
const SAFE_LANGUAGE = /^[A-Za-z0-9_+.#-]{1,32}$/;
const SAFE_CLASS_NAME = /^[A-Za-z0-9_-]{1,48}$/;

type ClassPath = readonly (readonly string[])[];

interface LeafToken {
  readonly text: string;
  readonly path: ClassPath;
}

interface LineFragment {
  readonly text: string;
  readonly path: ClassPath;
}

interface HighlightAstNode {
  type?: unknown;
  value?: unknown;
  properties?: unknown;
  children?: unknown;
}

interface FileLinkEnvironment {
  readonly onFileLink: (target: FileLinkTarget) => void;
  readonly disabled: boolean;
}

const FileLinkContext = createContext<FileLinkEnvironment>({
  onFileLink: () => undefined,
  disabled: false,
});

const DISABLED_FILE_LINK_CONTEXT: FileLinkEnvironment = {
  onFileLink: () => undefined,
  disabled: true,
};

/** Streaming bubbles render plain code and highlight once the message is durable. */
const HighlightCodeContext = createContext(true);

const highlightCache = createBoundedCache<string, LineFragment[][] | undefined>(32);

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
      {/* Interactive buttons must not nest inside anchors: keep link children as plain code. */}
      <FileLinkContext.Provider value={DISABLED_FILE_LINK_CONTEXT}>{children}</FileLinkContext.Provider>
    </a>
  );
}

function textOf(node: ReactNode): string {
  if (typeof node === 'string' || typeof node === 'number') {
    return String(node);
  }
  if (Array.isArray(node)) {
    return Array.from(node as Iterable<ReactNode>, (child) => textOf(child)).join('');
  }
  if (isValidElement<{ children?: ReactNode }>(node)) {
    return textOf(node.props.children);
  }
  return '';
}

function extractLanguage(className: string | undefined): string {
  if (typeof className !== 'string') {
    return '';
  }
  for (const token of className.split(/\s+/)) {
    if (!token.startsWith('language-')) {
      continue;
    }
    const candidate = token.slice('language-'.length);
    return SAFE_LANGUAGE.test(candidate) ? candidate : '';
  }
  return '';
}

function sanitizeCodeClassName(className: string | undefined): string | undefined {
  if (typeof className !== 'string') {
    return undefined;
  }
  const tokens = className.split(/\s+/).filter((token) => {
    if (token.startsWith('language-')) {
      return SAFE_LANGUAGE.test(token.slice('language-'.length));
    }
    return SAFE_CLASS_NAME.test(token);
  });
  return tokens.length > 0 ? tokens.join(' ') : undefined;
}

function sanitizeClasses(value: unknown): string[] {
  const names: string[] = [];
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        names.push(item);
      }
    }
  } else if (typeof value === 'string') {
    names.push(...value.split(/\s+/));
  }
  return names.filter((name) => SAFE_CLASS_NAME.test(name));
}

function collectLeafTokens(node: unknown, path: ClassPath, tokens: LeafToken[]): void {
  if (node === null || typeof node !== 'object') {
    return;
  }
  const record = node as HighlightAstNode;
  if (record.type === 'text') {
    if (typeof record.value === 'string' && record.value !== '') {
      tokens.push({ text: record.value, path });
    }
    return;
  }
  if (record.type !== 'root' && record.type !== 'element') {
    return;
  }
  let nextPath = path;
  if (record.type === 'element' && record.properties !== null && typeof record.properties === 'object') {
    const properties = record.properties as { className?: unknown };
    const classes = sanitizeClasses(properties.className);
    if (classes.length > 0) {
      nextPath = [...path, classes];
    }
  }
  if (!Array.isArray(record.children)) {
    return;
  }
  for (const child of record.children) {
    collectLeafTokens(child, nextPath, tokens);
  }
}

/**
 * Split a lowlight HAST tree into per-line fragments. Multi-line tokens (block
 * comments, template strings, etc.) repeat their class path on every line so
 * line numbers stay aligned with rendered spans.
 */
function splitHighlightedLines(root: unknown, lineCount: number): LineFragment[][] | undefined {
  const leaves: LeafToken[] = [];
  collectLeafTokens(root, [], leaves);
  const lines: LineFragment[][] = [];
  let current: LineFragment[] = [];
  lines.push(current);
  for (const leaf of leaves) {
    const parts = leaf.text.split('\n');
    for (let index = 0; index < parts.length; index += 1) {
      if (index > 0) {
        current = [];
        lines.push(current);
      }
      const part = parts[index];
      if (part !== undefined && part !== '') {
        current.push({ text: part, path: leaf.path });
      }
    }
  }
  return lines.length === lineCount ? lines : undefined;
}

function highlightLines(grammar: GrammarName, code: string, lineCount: number): LineFragment[][] | undefined {
  const key = `${grammar}\u0000${code}`;
  if (highlightCache.has(key)) {
    return highlightCache.get(key);
  }
  let result: LineFragment[][] | undefined;
  try {
    const tree: unknown = lowlight.highlight(grammar, code);
    result = splitHighlightedLines(tree, lineCount);
  } catch {
    // Highlighting is a rendering enhancement: a grammar failure falls back to
    // the plain-text line renderer instead of breaking the message.
    result = undefined;
  }
  highlightCache.set(key, result);
  return result;
}

function renderFragment(fragment: LineFragment, key: string): ReactNode {
  let node: ReactNode = fragment.text;
  for (let index = fragment.path.length - 1; index >= 1; index -= 1) {
    const classes = fragment.path[index];
    if (classes !== undefined && classes.length > 0) {
      node = <span className={classes.join(' ')}>{node}</span>;
    }
  }
  const outer = fragment.path[0];
  if (outer === undefined || outer.length === 0) {
    return node;
  }
  return (
    <span className={outer.join(' ')} key={key}>
      {node}
    </span>
  );
}

function renderLineContent(line: string, fragments: readonly LineFragment[] | undefined, lineIndex: number): ReactNode {
  if (fragments === undefined || fragments.length === 0) {
    return line === '' ? ' ' : line;
  }
  return fragments.map((fragment, index) => renderFragment(fragment, `${String(lineIndex)}-${String(index)}`));
}

function renderCode(
  className: string | undefined,
  children: ReactNode,
  onFileLink: (target: FileLinkTarget) => void,
  allowFileLinks: boolean,
  highlightCode: boolean,
): ReactNode {
  const text = textOf(children);
  const language = extractLanguage(className);
  const isBlock = language !== '' || text.includes('\n');
  if (!isBlock) {
    const target = allowFileLinks ? parseFileLink(text) : null;
    if (target !== null) {
      return <FileLinkButton text={text} target={target} source="chat" onOpen={onFileLink} />;
    }
    return <code className={sanitizeCodeClassName(className)}>{children}</code>;
  }
  const codeText = text.replace(/\r\n?/g, '\n').replace(/\n$/, '');
  const lines = codeText.split('\n');
  const grammar = LANGUAGE_ALIASES.get(language.toLowerCase());
  const fragments =
    !highlightCode || grammar === undefined || codeText === ''
      ? undefined
      : highlightLines(grammar, codeText, lines.length);
  return (
    <code className={`code-block-code${language !== '' ? ` language-${language}` : ''}`} data-lang={language}>
      {lines.map((line, index) => (
        <span className="code-line" key={`${String(index)}-${line.slice(0, 16)}`}>
          <span className="code-line-no" aria-hidden="true">
            {index + 1}
          </span>
          <span className="code-line-text">{renderLineContent(line, fragments?.[index], index)}</span>
        </span>
      ))}
    </code>
  );
}

function MarkdownCode({ className, children }: { className?: string; children?: ReactNode }): ReactNode {
  const environment = useContext(FileLinkContext);
  const highlightCode = useContext(HighlightCodeContext);
  return renderCode(className, children, environment.onFileLink, !environment.disabled, highlightCode);
}

export interface MarkdownProps {
  content: string;
  onFileLink?: (target: FileLinkTarget) => void;
  /** Set false while streaming so code highlights once instead of per delta. */
  highlightCode?: boolean;
}

/**
 * Safe Markdown renderer: react-markdown outputs React elements (never raw
 * HTML / dangerouslySetInnerHTML); rehype-sanitize strips unsafe markup and
 * links are filtered to http(s)/mailto/relative targets. Fenced code blocks
 * render with per-line numbers and locally bundled syntax highlighting
 * (unknown languages fall back to plain text); inline code that parses as a
 * workspace-relative `path[:line[-line]]` becomes a clickable file link.
 *
 * Memoized and backed by a bounded highlight cache so streaming deltas or
 * unrelated ChatView updates never re-highlight completed messages.
 */
export const Markdown = memo(function Markdown({
  content,
  onFileLink = () => undefined,
  highlightCode = true,
}: MarkdownProps): ReactNode {
  return (
    <div className="markdown">
      <FileLinkContext.Provider value={{ onFileLink, disabled: false }}>
        <HighlightCodeContext.Provider value={highlightCode}>
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            rehypePlugins={[rehypeSanitize]}
            components={{
              a: ({ href, children }) => renderLink(href, children),
              pre: ({ children }) => <pre className="code-block">{children}</pre>,
              code: MarkdownCode,
            }}
          >
            {content}
          </ReactMarkdown>
        </HighlightCodeContext.Provider>
      </FileLinkContext.Provider>
    </div>
  );
});
