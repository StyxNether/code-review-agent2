import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Built React SPA directory (packages/web/dist), resolved from the CLI package. */
export function defaultWebDistDir(): string {
  return path.resolve(fileURLToPath(new URL('../../web/dist', import.meta.url)));
}

/** Repository eval fixtures directory (eval/cases), resolved from the CLI package. */
export function defaultEvalCasesDir(): string {
  return path.resolve(fileURLToPath(new URL('../../../eval/cases', import.meta.url)));
}

/** Reads the CLI package version (falls back to `0.0.0` only if unreadable). */
export function cliVersion(): string {
  try {
    const raw = readFileSync(new URL('../package.json', import.meta.url), 'utf8');
    const parsed = JSON.parse(raw) as { version?: unknown };
    return typeof parsed.version === 'string' && parsed.version !== '' ? parsed.version : '0.0.0';
  } catch {
    return '0.0.0';
  }
}
