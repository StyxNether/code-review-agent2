import type {
  ChatModelPort,
  EnvVarWriterPort,
  ProbeResult,
  ResolvedModel,
} from '@cra2/core';
import type { startServer } from '@cra2/server';

/** Injectable boundaries used by `runCli` (tests/embedding); defaults use real core/server. */
export interface CliDeps {
  envWriter?: EnvVarWriterPort;
  startServer?: typeof startServer;
  createModel?: (resolved: ResolvedModel) => ChatModelPort;
  probe?: (resolved: ResolvedModel) => Promise<ProbeResult>;
  clock?: () => Date;
  /** Abort signal for the foreground `serve` command (tests abort to stop). */
  signal?: AbortSignal;
  /** Override eval cases directory (defaults to repository `eval/cases`). */
  evalCasesDir?: string;
}
