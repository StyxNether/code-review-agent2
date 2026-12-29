#!/usr/bin/env node
import { runCli } from './cli.js';
import { createNodeIo } from './io.js';

// All CLI output is UTF-8; console code pages on Windows may still affect glyph
// rendering, but the byte stream written by Node stays UTF-8.
try {
  process.stdout.setDefaultEncoding('utf8');
  process.stderr.setDefaultEncoding('utf8');
} catch {
  // Streams without setDefaultEncoding (e.g. redirected pipes) are fine as-is.
}

const first = process.argv[2];
const handlesSignal = first === undefined || first === 'serve' || first === 'review';
const controller = new AbortController();
if (handlesSignal) {
  // Only long-running commands install handlers; other commands keep Node's
  // default Ctrl+C termination behavior. The second Ctrl+C terminates too
  // because `once` handlers are removed after the first signal.
  process.once('SIGINT', () => controller.abort());
  process.once('SIGTERM', () => controller.abort());
}

const io = createNodeIo();
let exitCode = 0;
try {
  exitCode = await runCli(
    process.argv.slice(2),
    io,
    handlesSignal ? { signal: controller.signal } : {},
  );
} finally {
  io.dispose?.();
}
process.exitCode = exitCode;
