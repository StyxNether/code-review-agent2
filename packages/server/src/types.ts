import type {
  ChatModelPort,
  EnvVarWriterPort,
  ProbeResult,
  ResolvedModel,
  SessionRecord,
} from '@cra2/core';
import type { PermissionRule } from '@cra2/protocol';

export interface ServerLogger {
  info(message: string): void;
  error(message: string, error?: unknown): void;
}

export interface ServerOptions {
  /** Data root directory (already resolved from CRA2_HOME / ~/.cra2 by the caller). */
  appHome: string;
  /** Injected environment; defaults to `process.env` at the server composition boundary. */
  env?: Record<string, string | undefined>;
  clock?: () => Date;
  /** Injected fetch passed to the LLM layer and provider model-directory lookup (fake HTTP in tests). */
  fetch?: typeof fetch;
  /** Injectable chat model port/factory used by tests and the Playwright fixture. */
  llm?: ChatModelPort | ((session: SessionRecord) => ChatModelPort);
  /** Injectable connectivity probe (tests/fixtures); defaults to core probe. */
  probe?: (resolved: ResolvedModel) => Promise<ProbeResult>;
  /** OS-level env persistence hooks used when onboarding stores an API key in env vars. */
  envWriter?: EnvVarWriterPort;
  /** Fixed auth token (tests); defaults to a fresh random 32-byte hex secret. */
  token?: string;
  /** Built SPA directory; defaults to `packages/web/dist`. */
  webDistDir?: string;
  /**
   * Test/fixture override for the context token budget (wins over model
   * `context_window` metadata). Default resolves per model in core config.
   */
  maxContextTokens?: number;
  /** SSE heartbeat comment interval in ms (default 15000). */
  heartbeatMs?: number;
  logger?: ServerLogger;
  defaultCwd?: string;
  permissionRules?: readonly PermissionRule[];
  approvalTimeoutMs?: number;
  /** TCP port for `startServer` (defaults to `CRA2_PORT` or a random free port). */
  port?: number;
}

/** Server handle usable without a listening socket (tests via `fetch`). */
export interface ServerApp {
  readonly token: string;
  readonly url: string;
  readonly port?: number;
  readonly fetch: (request: Request) => Response | Promise<Response>;
  close(): Promise<void>;
}

/** Server handle bound to a loopback TCP socket. */
export interface RunningServer extends ServerApp {
  readonly port: number;
  readonly host: string;
  readonly url: string;
}
