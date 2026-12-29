import { describe, expect, it } from 'vitest';
import { WEB_PACKAGE_NAME } from '../src/index.js';

describe('@cra2/web scaffold', () => {
  it('exposes its package name', () => {
    expect(WEB_PACKAGE_NAME).toBe('@cra2/web');
  });
});
