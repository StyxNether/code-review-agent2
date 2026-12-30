import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UsagePage } from '../src/components/UsagePage';

describe('UsagePage', () => {
  it('renders the usage overview shell with cache metrics and session section', () => {
    const html = renderToStaticMarkup(<UsagePage />);
    expect(html).toContain('data-testid="usage-page"');
    expect(html).toContain('用量与缓存');
    expect(html).toContain('刷新');
    expect(html).toContain('按会话统计');
    expect(html).toContain('暂无用量记录');
  });
});
