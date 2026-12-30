import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));

type PackageName = 'protocol' | 'core' | 'server' | 'web' | 'cli';

const packageNames: readonly PackageName[] = ['protocol', 'core', 'server', 'web', 'cli'];

/** Internal workspace packages each package may depend on (Design §3.1). */
const allowedInternalDependencies: Record<PackageName, readonly string[]> = {
  protocol: [],
  core: ['@cra2/protocol'],
  server: ['@cra2/protocol', '@cra2/core'],
  web: ['@cra2/protocol'],
  cli: ['@cra2/protocol', '@cra2/core', '@cra2/server'],
};

function collectTsFiles(dir: string): string[] {
  const files: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const fullPath = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules' || entry.name === 'dist') {
        continue;
      }
      files.push(...collectTsFiles(fullPath));
    } else if (entry.isFile() && (entry.name.endsWith('.ts') || entry.name.endsWith('.tsx'))) {
      files.push(fullPath);
    }
  }
  return files;
}

function importSpecifiers(source: string): string[] {
  const specifiers = new Set<string>();
  const patterns = [
    /\bfrom\s+['"]([^'"]+)['"]/g,
    /\bimport\s+['"]([^'"]+)['"]/g,
    /\bimport\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
    /\brequire\s*\(\s*['"]([^'"]+)['"]\s*\)/g,
  ];
  for (const pattern of patterns) {
    for (const match of source.matchAll(pattern)) {
      const specifier = match[1];
      if (specifier !== undefined) {
        specifiers.add(specifier);
      }
    }
  }
  return [...specifiers];
}

function internalPackageOf(specifier: string): string | undefined {
  const match = /^(@cra2\/[^/]+)/.exec(specifier);
  return match?.[1];
}

function packageDir(name: PackageName): string {
  return path.join(repoRoot, 'packages', name);
}

function readManifest(name: PackageName): {
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
  peerDependencies?: Record<string, string>;
} {
  return JSON.parse(readFileSync(path.join(packageDir(name), 'package.json'), 'utf8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
  };
}

function collectInternalImports(name: PackageName): { file: string; specifier: string }[] {
  const imports: { file: string; specifier: string }[] = [];
  for (const area of ['src', 'test']) {
    for (const file of collectTsFiles(path.join(packageDir(name), area))) {
      for (const specifier of importSpecifiers(readFileSync(file, 'utf8'))) {
        const internal = internalPackageOf(specifier);
        if (internal !== undefined) {
          imports.push({ file, specifier: internal });
        }
      }
    }
  }
  return imports;
}

describe('workspace dependency direction', () => {
  for (const name of packageNames) {
    it(`${name} only imports allowed workspace packages`, () => {
      const allowed = allowedInternalDependencies[name];
      for (const { file, specifier } of collectInternalImports(name)) {
        expect(allowed, `${file} imports ${specifier}`).toContain(specifier);
      }
    });

    it(`${name} package.json only declares allowed workspace dependencies`, () => {
      const manifest = readManifest(name);
      const declared = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.devDependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ].filter((dependency) => dependency.startsWith('@cra2/'));
      for (const dependency of declared) {
        expect(allowedInternalDependencies[name], `${name} declares ${dependency}`).toContain(dependency);
      }
    });
  }

  it('protocol has no workspace dependencies', () => {
    expect(allowedInternalDependencies.protocol).toEqual([]);
    expect(readManifest('protocol').dependencies ?? {}).toEqual({ zod: expect.any(String) as unknown });
  });

  it('core does not import server, web, or cli', () => {
    const forbidden = ['@cra2/server', '@cra2/web', '@cra2/cli'];
    const imports = collectInternalImports('core').map((entry) => entry.specifier);
    for (const specifier of imports) {
      expect(forbidden).not.toContain(specifier);
    }
  });

  it('web only imports protocol and never core/server/cli', () => {
    const imports = collectInternalImports('web').map((entry) => entry.specifier);
    for (const specifier of imports) {
      expect(specifier).toBe('@cra2/protocol');
    }
    const manifest = readManifest('web');
    const declared = Object.keys({ ...manifest.dependencies, ...manifest.devDependencies });
    expect(declared.filter((dependency) => dependency.startsWith('@cra2/'))).toEqual(['@cra2/protocol']);
  });

  it('finds at least one source file per package', () => {
    for (const name of packageNames) {
      expect(collectTsFiles(path.join(packageDir(name), 'src')).length).toBeGreaterThan(0);
    }
  });
});
