import { spawn } from 'node:child_process';
import { createInterface, type Interface } from 'node:readline';

/** I/O boundary for CLI commands so tests can drive them without real terminals. */
export interface CliIo {
  stdout(text: string): void;
  stderr(text: string): void;
  env: Record<string, string | undefined>;
  cwd: string;
  /** True only for interactive terminals (uninstall requires confirmation). */
  isTTY: boolean;
  platform: NodeJS.Platform;
  readStdin(): Promise<string>;
  /** Prompts for yes/no with a default; only called when `isTTY` is true. */
  confirm(question: string, defaultYes: boolean): Promise<boolean>;
  openBrowser(url: string): void;
  /** Releases interactive resources (readline) after a command finishes. */
  dispose?(): void;
}

async function readAllStdin(): Promise<string> {
  process.stdin.setEncoding('utf8');
  let text = '';
  for await (const chunk of process.stdin) {
    text += typeof chunk === 'string' ? chunk : Buffer.from(chunk as Uint8Array).toString('utf8');
  }
  return text;
}

function openInBrowser(url: string, platform: NodeJS.Platform): void {
  let command: string;
  let args: string[];
  if (platform === 'win32') {
    command = 'cmd';
    args = ['/c', 'start', '', url];
  } else if (platform === 'darwin') {
    command = 'open';
    args = [url];
  } else {
    command = 'xdg-open';
    args = [url];
  }
  try {
    const child = spawn(command, args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
    });
    child.on('error', () => undefined);
    child.unref();
  } catch {
    // The URL is always printed to stdout; opening the browser is best effort.
  }
}

export interface NodeIoOverrides {
  env?: Record<string, string | undefined>;
  cwd?: string;
  isTTY?: boolean;
  platform?: NodeJS.Platform;
  openBrowser?: (url: string) => void;
  /** Injectable streams for confirm prompts (tests). */
  input?: NodeJS.ReadableStream;
  output?: NodeJS.WritableStream;
}

/** Real process-backed I/O used by the installed CLI entry point. */
export function createNodeIo(overrides: NodeIoOverrides = {}): CliIo {
  const env = overrides.env ?? { ...process.env };
  const input = overrides.input ?? process.stdin;
  const output = overrides.output ?? process.stdout;
  let reader: Interface | undefined;
  let readerClosed = false;
  const queuedLines: string[] = [];
  const lineWaiters: Array<(line: string) => void> = [];

  function ensureReader(): void {
    if (reader !== undefined) {
      return;
    }
    reader = createInterface({ input, output, terminal: false });
    reader.on('line', (line) => {
      const waiter = lineWaiters.shift();
      if (waiter !== undefined) {
        waiter(line);
      } else {
        queuedLines.push(line);
      }
    });
    reader.on('close', () => {
      readerClosed = true;
      while (lineWaiters.length > 0) {
        lineWaiters.shift()?.('');
      }
    });
  }

  return {
    stdout: (text) => {
      process.stdout.write(text);
    },
    stderr: (text) => {
      process.stderr.write(text);
    },
    env,
    cwd: overrides.cwd ?? process.cwd(),
    isTTY: overrides.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    platform: overrides.platform ?? process.platform,
    readStdin: readAllStdin,
    async confirm(question: string, defaultYes: boolean): Promise<boolean> {
      ensureReader();
      const hint = defaultYes ? '[Y/n]' : '[y/N]';
      output.write(`${question} ${hint} `);
      const line =
        queuedLines.length > 0
          ? (queuedLines.shift() ?? '')
          : readerClosed
            ? ''
            : await new Promise<string>((resolve) => {
                lineWaiters.push(resolve);
              });
      const answer = line.trim().toLowerCase();
      if (answer === '') {
        return defaultYes;
      }
      return answer === 'y' || answer === 'yes' || answer === '是';
    },
    openBrowser:
      overrides.openBrowser ?? ((url) => openInBrowser(url, overrides.platform ?? process.platform)),
    dispose() {
      if (reader !== undefined) {
        reader.close();
        reader = undefined;
      }
    },
  };
}
