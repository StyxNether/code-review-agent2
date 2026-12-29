import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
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

describe('Markdown security', () => {
  it('sanitizes raw HTML, event handlers and javascript links', () => {
    const html = renderToStaticMarkup(
      <Markdown
        content={[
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
        ].join('\n')}
      />,
    );
    expect(html).not.toContain('<script');
    expect(html).not.toContain('onerror');
    expect(html).not.toContain('javascript:');
    expect(html).toContain('<h1>标题</h1>');
    expect(html).toContain('<strong>加粗</strong>');
    expect(html).toContain('href="https://example.com/path"');
    expect(html).toContain('const value = 1;');
    expect(html).toContain('code-block');
    expect(html).toContain('code-line-no');
  });

  it('keeps unsafe links as plain text and marks external links safe', () => {
    const html = renderToStaticMarkup(
      <Markdown content={'[xss](javascript:alert(1)) [data](data:text/html,<script>1</script>) [ok](https://a.example)'} />,
    );
    expect(html).not.toContain('javascript:');
    expect(html).not.toContain('data:text/html');
    expect(html).toContain('rel="noopener noreferrer"');
    expect(html).toContain('target="_blank"');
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
