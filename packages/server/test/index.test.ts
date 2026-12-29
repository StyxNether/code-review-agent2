import { describe, expect, it } from 'vitest';
import { SERVER_PACKAGE_NAME } from '../src/index.js';

describe('@cra2/server scaffold', () => {
  it('exposes its package name', () => {
    expect(SERVER_PACKAGE_NAME).toBe('@cra2/server');
  });
});
