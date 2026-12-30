import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const serverSrc = fileURLToPath(new URL('../src', import.meta.url));

function listTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      files.push(...listTsFiles(fullPath));
    } else if (entry.isFile() && entry.name.endsWith('.ts')) {
      files.push(fullPath);
    }
  }
  return files;
}

describe('server layering (Design §3.1/§12.1)', () => {
  it('routes, views and HTTP helpers never read storage directly', () => {
    const files = [
      ...listTsFiles(path.join(serverSrc, 'routes')),
      path.join(serverSrc, 'views.ts'),
      path.join(serverSrc, 'http.ts'),
    ];
    for (const file of files) {
      const relative = path.relative(serverSrc, file);
      const source = readFileSync(file, 'utf8');
      expect(source, `${relative} must use core read-model/service APIs`).not.toMatch(/\bctx\.storage\b/);
      expect(source, `${relative} must not bypass core via ctx.core.storage`).not.toMatch(
        /\bctx\.core\.storage\b/,
      );
      expect(source, `${relative} must not destructure storage from ctx`).not.toMatch(
        /\{\s*[^}]*\bstorage\b[^}]*\}\s*=\s*ctx\b/,
      );
      expect(source, `${relative} must not import raw storage factories from core`).not.toMatch(
        /from\s+['"]@cra2\/core['"][^;]*\b(createStorage|openStorageDatabase)\b/s,
      );
    }
  });

  it('exposes read-model and workspace services on the server context', async () => {
    const { createServerContext } = await import('../src/context.js');
    const { mkdtempSync, mkdirSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const root = mkdtempSync(path.join(tmpdir(), 'cra2-layering-'));
    const appHome = path.join(root, 'home');
    mkdirSync(appHome, { recursive: true });
    const ctx = await createServerContext({ appHome, env: { HOME: root }, token: 't' });
    try {
      expect(typeof ctx.readModel.getSessionDetail).toBe('function');
      expect(typeof ctx.workspaces.list).toBe('function');
      expect('storage' in ctx).toBe(false);
      // settings.json compaction threshold is read live by the shared context manager.
      expect(ctx.context.compactionThreshold).toBe(0.8);
      ctx.config.updateSettings({ compaction: { threshold: 0.5 } });
      expect(ctx.context.compactionThreshold).toBe(0.5);
    } finally {
      await ctx.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
