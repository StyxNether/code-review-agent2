import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { PermissionModeSelect } from '../src/components/ChatView';

describe('PermissionModeSelect', () => {
  it('disables mode switching while a run is active and keeps it available when idle', () => {
    const running = renderToStaticMarkup(
      <PermissionModeSelect value="full" running onRequestChange={() => undefined} />,
    );
    expect(running).toContain('disabled');
    expect(running).toContain('运行中不能切换权限模式');
    expect(running).toContain('aria-label="权限模式"');

    const idle = renderToStaticMarkup(
      <PermissionModeSelect value="full" running={false} onRequestChange={() => undefined} />,
    );
    expect(idle).not.toContain('disabled');
    expect(idle).not.toContain('运行中不能切换权限模式');
    expect(idle).toContain('value="full"');
  });
});
