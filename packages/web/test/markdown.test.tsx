import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type { FileLinkTarget } from '../src/file-links';
import { Markdown } from '../src/components/Markdown';

const srcRoot = fileURLToPath(new URL('../src', import.meta.url));

function collectSourceFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...collectSourceFiles(fullPath));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      files.push(fullPath);
    }
  }
  return files;
}

function renderMarkdown(content: string, onFileLink?: (target: FileLinkTarget) => void): string {
  return renderToStaticMarkup(
    <Markdown content={content} {...(onFileLink !== undefined ? { onFileLink } : {})} />,
  );
}

function decodeText(html: string): string {
  return html
    .replace(/<[^>]+>/g, '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#x27;/g, "'")
    .replace(/&amp;/g, '&');
}

/** Split rendered markup into per-line chunks (each starts with .code-line). */
function codeLines(html: string): string[] {
  return html.split('<span class="code-line">').slice(1);
}

describe('Markdown security', () => {
  it('sanitizes raw HTML, event handlers and javascript links', () => {
    const html = renderMarkdown(
      [
        '# 标题',
        '',
        '**加粗** 与 `代码`',
        '',
        '<script>window.__xss = 1</script>',
        '',
        '<img src="x" onerror="alert(1)" />',
        '',
        '[点击](javascript:alert(1))',
        '',
        '[正常链接](https://example.com/path)',
        '',
        '```ts',
        'const value = 1;',
        '```',
      ].join('\n'),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>加粗</strong>');
    expect(html).toContain('href="https://example.com/path"');
    expect(decodeText(html)).toContain('const value = 1;');
    expect(html).toContain('code-block');
    expect(html).toContain('code-line-no');
    expect(html).toContain('hljs-keyword');
  });

  it('keeps unsafe links as plain text and marks external links safe', () => {
    const html = renderMarkdown(
      '[xss](javascript:alert(1)) [data](data:text/html,<script>1</script>) [ok](https://a.example)',
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
  });

  it('escapes HTML and script inside highlighted code blocks', () => {
    const html = renderMarkdown(
      ['```html', '<script>window.__xss = 1</script>', '<img src=x onerror="alert(1)">', '```'].join('\n'),
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('<img');
    expect(html).not.toContain('</script>');
    expect(html).toContain('&lt;');
    expect(html).toContain('hljs-tag');
    expect(html).toContain('code-line-no');
    expect(decodeText(html)).toContain('<script>window.__xss = 1</script>');
    expect(decodeText(html)).toContain('<img src=x onerror="alert(1)">');
  });

  it('keeps dangerous links inert next to highlighted code blocks', () => {
    const html = renderMarkdown(
      ['[点击](javascript:alert(1))', '', '```js', 'const url = "javascript:alert(1)";', '```'].join('\n'),
    );
    expect(html).not.toContain('href="javascript:');
    expect(html).toContain('hljs-string');
    expect(decodeText(html)).toContain('const url = "javascript:alert(1)";');
  });

  it('rejects unsafe fence identifiers instead of emitting arbitrary classes', () => {
    const html = renderMarkdown(['```ts" onmouseover="alert(1)', 'const value = 1;', '```'].join('\n'));
    expect(html).not.toContain('onmouseover');
    expect(html).not.toContain('language-ts"');
    expect(html).not.toContain('hljs-');
    expect(html).toContain('code-line-no');
    expect(decodeText(html)).toContain('const value = 1;');

    const emptyInjected = renderMarkdown(['```ts"onmouseover=alert(1)', '```'].join('\n'));
    expect(emptyInjected).not.toContain('onmouseover');
    expect(emptyInjected).not.toContain('language-ts');
    expect(emptyInjected).not.toContain('&quot;');
    expect(emptyInjected).toContain('code-block');
  });
});

describe('Markdown syntax highlighting', () => {
  it('highlights known languages with token spans and preserves layout', () => {
    const html = renderMarkdown(
      [
        '```ts',
        'const count: number = 42; // answer',
        'function greet(name: string) {',
        '  return `hi ${name}`;',
        '}',
        '```',
      ].join('\n'),
    );
    expect(html).toContain('class="code-block-code language-ts"');
    expect(html).toContain('data-lang="ts"');
    expect(html).toContain('hljs-keyword');
    expect(html).toContain('hljs-number');
    expect(html).toContain('hljs-comment');
    expect(html).toContain('hljs-string');
    expect(html).toContain('hljs-title');
    const lines = codeLines(html);
    expect(lines).toHaveLength(4);
    expect(lines[0]).toContain('aria-hidden="true">1<');
    expect(lines[0]).toContain('hljs-keyword');
    expect(lines[2]).toContain('aria-hidden="true">3<');
    expect(lines[2]).toContain('hljs-string');
  });

  it('covers the curated language set and aliases', () => {
    const cases: Array<{ language: string; code: string; expectedClass: string }> = [
      { language: 'js', code: 'const value = 1;', expectedClass: 'hljs-keyword' },
      { language: 'jsx', code: 'const App = () => <div className="x">hi</div>;', expectedClass: 'hljs-tag' },
      {
        language: 'tsx',
        code: 'const App = (props: { name: string }) => <span>{props.name}</span>;',
        expectedClass: 'hljs-keyword',
      },
      { language: 'json', code: '{"name": "cra2", "count": 2}', expectedClass: 'hljs-attr' },
      { language: 'python', code: 'def greet(name):\n    return f"hi {name}"', expectedClass: 'hljs-keyword' },
      { language: 'bash', code: 'echo "hello"', expectedClass: 'hljs-built_in' },
      { language: 'shell', code: 'for f in *.txt; do echo "$f"; done', expectedClass: 'hljs-keyword' },
      { language: 'sql', code: 'SELECT id FROM users WHERE id = 1;', expectedClass: 'hljs-keyword' },
      { language: 'yaml', code: 'name: cra2\ncount: 2', expectedClass: 'hljs-attr' },
      { language: 'css', code: '.card { color: red; }', expectedClass: 'hljs-selector-class' },
      { language: 'html', code: '<div class="card">hi</div>', expectedClass: 'hljs-tag' },
      { language: 'xml', code: '<root><item /></root>', expectedClass: 'hljs-tag' },
      { language: 'markdown', code: '# Title\n\n**bold**', expectedClass: 'hljs-section' },
      { language: 'c', code: 'int main(void) { return 0; }', expectedClass: 'hljs-type' },
      { language: 'cpp', code: 'std::string name = "cra2";', expectedClass: 'hljs-string' },
      { language: 'java', code: 'public class Main { }', expectedClass: 'hljs-keyword' },
      { language: 'go', code: 'func main() { fmt.Println("hi") }', expectedClass: 'hljs-keyword' },
      { language: 'rust', code: 'fn main() { println!("hi"); }', expectedClass: 'hljs-keyword' },
    ];
    for (const entry of cases) {
      const html = renderMarkdown([`\`\`\`${entry.language}`, entry.code, '```'].join('\n'));
      expect(html, entry.language).toContain('class="code-block-code');
      expect(html, entry.language).toContain(`language-${entry.language}`);
      expect(html, entry.language).toContain(`data-lang="${entry.language}"`);
      expect(html, entry.language).toContain(entry.expectedClass);
    }
  });

  it('falls back to plain text for unknown languages while keeping line numbers', () => {
    const html = renderMarkdown(['```unknownlang', 'line one', 'line two', '```'].join('\n'));
    expect(html).toContain('class="code-block-code language-unknownlang"');
    expect(html).toContain('data-lang="unknownlang"');
    expect(html).not.toContain('hljs-');
    expect(html).toContain('code-line-no');
    const lines = codeLines(html);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('aria-hidden="true">1<');
    expect(lines[1]).toContain('aria-hidden="true">2<');
    expect(html).toContain('line one');
    expect(html).toContain('line two');
  });

  it('falls back to plain text for prototype-like language names', () => {
    for (const language of ['constructor', '__proto__', 'toString', 'hasOwnProperty']) {
      const html = renderMarkdown([`\`\`\`${language}`, 'const value = 1;', '```'].join('\n'));
      expect(html, language).not.toContain('hljs-');
      expect(html, language).toContain(`data-lang="${language}"`);
      expect(html, language).toContain('code-line-no');
      expect(html, language).toContain('const value = 1;');
    }
  });

  it('keeps unlabeled, blank and empty code blocks working', () => {
    const unlabeled = renderMarkdown(['```', 'plain text', '```'].join('\n'));
    expect(unlabeled).toContain('class="code-block-code"');
    expect(unlabeled).toContain('data-lang=""');
    expect(unlabeled).not.toContain('hljs-');
    expect(codeLines(unlabeled)).toHaveLength(1);
    expect(unlabeled).toContain('plain text');

    const empty = renderMarkdown(['```ts', '```'].join('\n'));
    expect(empty).toContain('code-block');
    expect(empty).toContain('code-line-no');
    expect(empty).not.toContain('hljs-');
    expect(codeLines(empty)).toHaveLength(1);

    const blank = renderMarkdown(['```ts', '', '```'].join('\n'));
    expect(blank).toContain('code-line-no');
    expect(blank).not.toContain('hljs-');
    expect(codeLines(blank)).toHaveLength(1);
  });

  it('keeps multiline tokens aligned with line numbers and blank lines', () => {
    const html = renderMarkdown(
      [
        '```js',
        '/* first',
        '   second */',
        '',
        'const tpl = `hello',
        'world`;',
        'const done = true;',
        '```',
      ].join('\n'),
    );
    const lines = codeLines(html);
    expect(lines).toHaveLength(6);
    expect(lines[0]).toContain('aria-hidden="true">1<');
    expect(lines[0]).toContain('hljs-comment');
    expect(lines[1]).toContain('aria-hidden="true">2<');
    expect(lines[1]).toContain('hljs-comment');
    expect(lines[2]).toContain('aria-hidden="true">3<');
    expect(lines[2]).not.toContain('hljs-');
    expect(lines[2]).toContain('code-line-text"> <');
    expect(lines[3]).toContain('aria-hidden="true">4<');
    expect(lines[3]).toContain('hljs-string');
    expect(lines[4]).toContain('aria-hidden="true">5<');
    expect(lines[4]).toContain('hljs-string');
    expect(lines[5]).toContain('aria-hidden="true">6<');
    expect(lines[5]).toContain('hljs-keyword');
  });

  it('normalizes CRLF input and keeps line numbers and tokens intact', () => {
    const html = renderMarkdown(
      ['```ts', 'const first: number = 1;', '// comment line', '```'].join('\r\n'),
    );
    const lines = codeLines(html);
    expect(lines).toHaveLength(2);
    expect(lines[0]).toContain('aria-hidden="true">1<');
    expect(lines[0]).toContain('hljs-keyword');
    expect(lines[0]).toContain('hljs-number');
    expect(lines[1]).toContain('aria-hidden="true">2<');
    expect(lines[1]).toContain('hljs-comment');
    expect(html).not.toContain('\r');
    expect(decodeText(html)).toContain('const first: number = 1;');
    expect(decodeText(html)).toContain('// comment line');
  });

  it('can skip highlighting for streaming bubbles while keeping plain code lines', () => {
    const html = renderToStaticMarkup(
      <Markdown
        content={['```ts', 'const streaming = 1;', '```'].join('\n')}
        highlightCode={false}
      />,
    );
    expect(html).toContain('code-block-code language-ts');
    expect(html).not.toContain('hljs-');
    expect(codeLines(html)).toHaveLength(1);
    expect(html).toContain('const streaming = 1;');
  });

  it('exports a memoized Markdown component', () => {
    const memoType = Symbol.for('react.memo');
    expect((Markdown as unknown as { $$typeof?: symbol }).$$typeof).toBe(memoType);
  });
});

describe('Markdown file links', () => {
  it('renders path-like inline code as clickable file links with data attributes', () => {
    const handler = vi.fn();
    const html = renderMarkdown(
      [
        '查看 `src/index.ts`、`src/index.ts:12`、`src/index.ts:12-20`。',
        '',
        '普通文本 `foo`、`some text` 不建链。',
      ].join('\n'),
      handler,
    );
    expect(html.match(/data-testid="file-link"/g) ?? []).toHaveLength(3);
    expect(html).toContain('type="button"');
    expect(html).toContain('class="file-link"');
    expect(html).toContain('data-link-source="chat"');
    expect(html).toContain('data-file-path="src/index.ts"');
    expect(html).toContain('data-line="12"');
    expect(html).toContain('data-end-line="20"');
    expect(html).toContain('aria-label="在文件页打开 src/index.ts 第 12-20 行"');
    expect(html).toContain('<code>src/index.ts:12-20</code>');
    expect(html).not.toContain('href=');
    // Non-path inline code stays plain; the valid links are the only buttons.
    expect(html).toContain('<code>foo</code>');
    expect(html).toContain('<code>some text</code>');
  });

  it('does not link absolute, drive, traversal, URL or dangerous inline text', () => {
    const handler = vi.fn();
    const dangerous = [
      '/etc/passwd',
      'C:/Users/demo/secret.ts',
      '../outside.ts',
      'src/../../outside.ts',
      'https://example.com/a.ts',
      'javascript:alert(1)',
      'data:text/html,<script>1</script>',
    ];
    const html = renderMarkdown(
      dangerous.map((value) => `\`${value}\``).join(' ') + ' [x](javascript:alert(1))',
      handler,
    );
    expect(html).not.toContain('data-testid="file-link"');
    expect(html).not.toContain('href="javascript:');
    expect(html).not.toContain('<script');
  });

  it('renders path-like inline code as a link even without a callback and keeps fenced blocks plain', () => {
    const withoutHandler = renderMarkdown('`src/index.ts:12`');
    expect(withoutHandler).toContain('data-testid="file-link"');
    expect(withoutHandler).toContain('data-file-path="src/index.ts"');
    expect(withoutHandler).toContain('data-line="12"');

    const handler = vi.fn();
    const fenced = renderMarkdown(['```', 'src/index.ts:12', '```'].join('\n'), handler);
    expect(fenced).not.toContain('data-testid="file-link"');
    expect(fenced).toContain('code-block');
    expect(decodeText(fenced)).toContain('src/index.ts:12');
  });

  it('keeps inline code inside links as plain code instead of nesting buttons in anchors', () => {
    const handler = vi.fn();
    const html = renderMarkdown('打开 [`src/app.ts`](https://example.com/docs) 与 `src/app.ts:1`', handler);
    const anchor = /<a [^>]*>.*?<\/a>/.exec(html)?.[0] ?? '';
    expect(anchor).toContain('href="https://example.com/docs"');
    expect(anchor).toContain('<code>src/app.ts</code>');
    expect(anchor).not.toContain('<button');
    expect(anchor).not.toContain('data-testid="file-link"');
    expect(html.match(/data-testid="file-link"/g) ?? []).toHaveLength(1);
    expect(html).toContain('data-file-path="src/app.ts"');
    expect(html).toContain('data-line="1"');
  });
});

describe('web source security constraints', () => {
  it('never uses dangerouslySetInnerHTML or innerHTML', () => {
    for (const file of collectSourceFiles(srcRoot)) {
      const source = readFileSync(file, 'utf8');
      expect(source, file).not.toMatch(/dangerouslySetInnerHTML\s*[:=]/);
      expect(source, file).not.toMatch(/\.innerHTML\s*=/);
    }
  });
});
