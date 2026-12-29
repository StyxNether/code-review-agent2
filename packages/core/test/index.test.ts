import { describe, expect, it } from 'vitest';
import { CORE_PACKAGE_NAME } from '../src/index.js';

describe('@cra2/core scaffold', () => {
  it('exposes its package name', () => {
    expect(CORE_PACKAGE_NAME).toBe('@cra2/core');
  });
});
