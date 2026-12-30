import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  fileLinkDescription,
  fileWorkspaceErrorMessage,
  isLineHighlighted,
  parseFileContentLines,
  parseFileLink,
  planTargetHighlight,
  resolveFileWorkspace,
} from '../src/file-links';
import { FileLinkButton } from '../src/components/FileLink';
import { FileContentLines } from '../src/components/FilesPage';
import { FindingLocation } from '../src/components/ReviewPage';

describe('parseFileLink', () => {
  it('accepts workspace-relative paths, lines and line ranges', () => {
    expect(parseFileLink('src/index.ts')).toEqual({ path: 'src/index.ts' });
    expect(parseFileLink('src/index.ts:12')).toEqual({ path: 'src/index.ts', line: 12 });
    expect(parseFileLink('src/index.ts:12-20')).toEqual({ path: 'src/index.ts', line: 12, endLine: 20 });
    expect(parseFileLink('buggy.py:1-2')).toEqual({ path: 'buggy.py', line: 1, endLine: 2 });
    expect(parseFileLink('docs/README')).toEqual({ path: 'docs/README' });
    expect(parseFileLink('src/app.c')).toEqual({ path: 'src/app.c' });
    expect(parseFileLink('main.c:1')).toEqual({ path: 'main.c', line: 1 });
    expect(parseFileLink('util.h:2')).toEqual({ path: 'util.h', line: 2 });
    expect(parseFileLink('app.r')).toEqual({ path: 'app.r' });
    expect(parseFileLink('a.c')).toEqual({ path: 'a.c' });
    expect(parseFileLink('package.json')).toEqual({ path: 'package.json' });
    expect(parseFileLink('README.md')).toEqual({ path: 'README.md' });
    expect(parseFileLink('.env')).toEqual({ path: '.env' });
    expect(parseFileLink('.env.local:2')).toEqual({ path: '.env.local', line: 2 });
    expect(parseFileLink('./src/app.ts')).toEqual({ path: 'src/app.ts' });
    expect(parseFileLink('src\\app.ts:3')).toEqual({ path: 'src/app.ts', line: 3 });
    expect(parseFileLink('  src/app.ts:3  ')).toEqual({ path: 'src/app.ts', line: 3 });
  });

  it('rejects absolute, drive, traversal, URL and outside-workspace paths', () => {
    const invalid = [
      '',
      '   ',
      'some text',
      'foo',
      '12',
      'foo:12',
      'console.log',
      'Math.max',
      'process.env',
      'e.g',
      '1.5',
      '/etc/passwd',
      '/etc/passwd:1',
      'C:/Users/demo/app.ts',
      'C:\\Users\\demo\\app.ts:2',
      'c:app.ts',
      '\\\\server\\share\\app.ts',
      '//server/share/app.ts',
      '../secret.txt',
      'src/../../secret.ts',
      'src/..',
      '..\\secret.txt',
      'src//app.ts',
      'src/app.ts/',
      'https://example.com/app.ts',
      'http://example.com/a.ts:1',
      'mailto:someone@example.com',
      'file:///etc/passwd',
      'src/app.ts:0',
      'src/app.ts:12-10',
      'src/app.ts:12-0',
      'src/app.ts:12:3',
      'src/app.ts:',
      'src/app.ts:abc',
      'src/app.ts:1-2-3',
      'data:text/html,<script>1</script>',
    ];
    for (const value of invalid) {
      expect(parseFileLink(value), value).toBeNull();
    }
  });

  it('describes targets for aria labels', () => {
    expect(fileLinkDescription({ path: 'src/a.ts' })).toBe('在文件页打开 src/a.ts');
    expect(fileLinkDescription({ path: 'src/a.ts', line: 7 })).toBe('在文件页打开 src/a.ts 第 7 行');
    expect(fileLinkDescription({ path: 'src/a.ts', line: 7, endLine: 9 })).toBe(
      '在文件页打开 src/a.ts 第 7-9 行',
    );
    expect(fileLinkDescription({ path: 'src/a.ts', line: 7, endLine: 7 })).toBe(
      '在文件页打开 src/a.ts 第 7 行',
    );
  });
});

describe('file workspace resolution', () => {
  const workspaces = [{ id: 'w1' }, { id: 'w2' }];

  it('resolves a matching workspace', () => {
    expect(resolveFileWorkspace(workspaces, 'w2')).toEqual({ ok: true, workspace: { id: 'w2' } });
  });

  it('explains missing or unknown workspace contexts', () => {
    expect(resolveFileWorkspace([], 'w1')).toEqual({ ok: false, reason: 'no_workspaces' });
    expect(resolveFileWorkspace(workspaces, '')).toEqual({ ok: false, reason: 'no_selection' });
    expect(resolveFileWorkspace(workspaces, 'missing')).toEqual({ ok: false, reason: 'unknown_workspace' });
    expect(fileWorkspaceErrorMessage('no_workspaces', 'a.py')).toBe('尚未添加工作区，无法在文件页打开 a.py');
    expect(fileWorkspaceErrorMessage('no_selection', 'a.py')).toBe('请先选择工作区，无法在文件页打开 a.py');
    expect(fileWorkspaceErrorMessage('unknown_workspace', 'a.py')).toBe(
      '工作区不存在或已被移除，无法在文件页打开 a.py',
    );
  });
});

describe('planTargetHighlight', () => {
  const bigPage = { startLine: 1, endLine: 2000, totalLines: 5000 };

  it('highlights a target line/range fully inside the loaded window', () => {
    expect(planTargetHighlight({ line: 60, endLine: 62 }, { startLine: 1, endLine: 80, totalLines: 80 })).toEqual({
      kind: 'range',
      range: { start: 60, end: 62 },
      notice: null,
    });
    expect(planTargetHighlight({ line: 2 }, { startLine: 1, endLine: 2, totalLines: 2 })).toEqual({
      kind: 'range',
      range: { start: 2, end: 2 },
      notice: null,
    });
    expect(planTargetHighlight({}, { startLine: 1, endLine: 2, totalLines: 2 })).toEqual({
      kind: 'range',
      range: null,
      notice: null,
    });
  });

  it('requests a refetch when the target line is beyond the loaded window', () => {
    expect(planTargetHighlight({ line: 2050, endLine: 2052 }, bigPage)).toEqual({
      kind: 'refetch',
      offset: 2050,
    });
  });

  it('reports lines past EOF and missing byte-capped windows', () => {
    expect(planTargetHighlight({ line: 90 }, { startLine: 1, endLine: 80, totalLines: 80 })).toEqual({
      kind: 'notice',
      notice: '目标行 90 超出文件范围（共 80 行）',
    });
    expect(planTargetHighlight({ line: 3 }, { startLine: 1, endLine: 2, totalLines: 80 })).toEqual({
      kind: 'refetch',
      offset: 3,
    });
  });

  it('explicitly reports ranges clipped by page window or EOF', () => {
    const windowPlan = planTargetHighlight({ line: 1, endLine: 3000 }, bigPage);
    expect(windowPlan.kind).toBe('range');
    if (windowPlan.kind === 'range') {
      expect(windowPlan.range).toEqual({ start: 1, end: 2000 });
      expect(windowPlan.notice).toContain('超出当前加载窗口');
      expect(windowPlan.notice).toContain('已高亮到第 2000 行');
    }

    const eofPlan = planTargetHighlight({ line: 70, endLine: 90 }, { startLine: 1, endLine: 80, totalLines: 80 });
    expect(eofPlan.kind).toBe('range');
    if (eofPlan.kind === 'range') {
      expect(eofPlan.range).toEqual({ start: 70, end: 80 });
      expect(eofPlan.notice).toContain('超出文件范围（共 80 行）');
      expect(eofPlan.notice).toContain('已高亮到第 80 行');
    }
  });
});

describe('file content line rendering', () => {
  it('splits read_file output into metadata and numbered lines', () => {
    const content = ['demo.py（共 2 行，显示 1-2）', '   1 | def divide(a, b):', '   2 |     return a / b'].join('\n');
    expect(parseFileContentLines(content)).toEqual([
      { text: 'demo.py（共 2 行，显示 1-2）' },
      { lineNumber: 1, text: '   1 | def divide(a, b):' },
      { lineNumber: 2, text: '   2 |     return a / b' },
    ]);
    expect(isLineHighlighted(2, { start: 1, end: 2 })).toBe(true);
    expect(isLineHighlighted(3, { start: 1, end: 2 })).toBe(false);
    expect(isLineHighlighted(undefined, { start: 1, end: 2 })).toBe(false);
    expect(isLineHighlighted(2, null)).toBe(false);
  });

  it('parses CRLF file content without stray carriage returns', () => {
    const content = [
      'demo.py（共 2 行，显示 1-2）',
      '   1 | def divide(a, b):',
      '   2 |     return a / b',
    ].join('\r\n');
    const lines = parseFileContentLines(content);
    expect(lines).toEqual([
      { text: 'demo.py（共 2 行，显示 1-2）' },
      { lineNumber: 1, text: '   1 | def divide(a, b):' },
      { lineNumber: 2, text: '   2 |     return a / b' },
    ]);
    expect(lines.some((line) => line.text.includes('\r'))).toBe(false);
  });

  it('renders highlighted target lines with data attributes', () => {
    const content = ['demo.py（共 3 行，显示 1-3）', '   1 | one', '   2 | two', '   3 | three'].join('\n');
    const html = renderToStaticMarkup(<FileContentLines content={content} highlight={{ start: 2, end: 3 }} />);
    expect(html).toContain('data-line-number="2"');
    expect(html).toContain('data-line-number="3"');
    expect(html).toContain('class="file-line file-line-highlight"');
    expect(html).toContain('data-highlighted="true"');
    expect(html.match(/file-line-highlight/g) ?? []).toHaveLength(2);
    expect(html).toContain('class="file-line"');
  });
});

describe('file link component rendering', () => {
  it('renders a button with data attributes and accessible label', () => {
    const html = renderToStaticMarkup(
      <FileLinkButton
        text="src/index.ts:12-20"
        target={{ path: 'src/index.ts', line: 12, endLine: 20 }}
        source="chat"
        onOpen={() => undefined}
      />,
    );
    expect(html).toContain('<button');
    expect(html).toContain('type="button"');
    expect(html).toContain('class="file-link"');
    expect(html).toContain('data-testid="file-link"');
    expect(html).toContain('data-link-source="chat"');
    expect(html).toContain('data-file-path="src/index.ts"');
    expect(html).toContain('data-line="12"');
    expect(html).toContain('data-end-line="20"');
    expect(html).toContain('aria-label="在文件页打开 src/index.ts 第 12-20 行"');
    expect(html).toContain('<code>src/index.ts:12-20</code>');
    expect(html).not.toContain('href=');
  });

  it('renders review finding locations as links only when path-like', () => {
    const linked = renderToStaticMarkup(
      <FindingLocation location="buggy.py:1-2" onOpen={() => undefined} />,
    );
    expect(linked).toContain('data-testid="file-link"');
    expect(linked).toContain('data-link-source="review"');
    expect(linked).toContain('data-file-path="buggy.py"');
    expect(linked).toContain('data-line="1"');
    expect(linked).toContain('data-end-line="2"');
    expect(linked).toContain('aria-label="在文件页打开 buggy.py 第 1-2 行"');

    const rootC = renderToStaticMarkup(<FindingLocation location="main.c:1" onOpen={() => undefined} />);
    expect(rootC).toContain('data-testid="file-link"');
    expect(rootC).toContain('data-file-path="main.c"');
    expect(rootC).toContain('data-line="1"');

    for (const location of ['<stdin>:1', 'C:/outside/a.py:1', '../secret.py:1', 'not-a-path', 'a.py:0']) {
      const plain = renderToStaticMarkup(<FindingLocation location={location} onOpen={() => undefined} />);
      expect(plain, location).not.toContain('file-link');
      const decoded = plain.replace(/&lt;/g, '<').replace(/&gt;/g, '>');
      expect(decoded, location).toBe(`<code>${location}</code>`);
    }
    const withoutHandler = renderToStaticMarkup(<FindingLocation location="buggy.py:1" />);
    expect(withoutHandler).toBe('<code>buggy.py:1</code>');
  });
});
