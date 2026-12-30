export const E2E_HOME_PREFIX: string;
export const E2E_WORKSPACE_PREFIX: string;

export interface FixtureRootOptions {
  tmpDir?: string;
  pid?: number;
  platform?: NodeJS.Platform;
  log?: (text: string) => void;
  prefixes?: readonly string[];
}

export interface SweepFixtureRootsOptions {
  tmpDir?: string;
  platform?: NodeJS.Platform;
  log?: (text: string) => void;
  prefixes?: readonly string[];
  configured?: string | undefined;
  isProcessAlive?: (pid: number) => boolean;
  now?: number;
  staleMs?: number;
}

export interface FixtureRootPaths {
  root: string;
  home: string;
  source: 'env' | 'created';
}

export function isSafeE2ERoot(
  candidate: unknown,
  options?: Pick<FixtureRootOptions, 'tmpDir' | 'platform' | 'prefixes'>,
): boolean;

export function isSafeE2EHomeRoot(
  candidate: unknown,
  options?: Pick<FixtureRootOptions, 'tmpDir' | 'platform'>,
): boolean;

export function isProcessAlive(pid: number): boolean;

export function sweepFixtureRoots(options?: SweepFixtureRootsOptions): void;

export function removeFixtureRoot(root: string, options?: FixtureRootOptions): boolean;

export function prepareFixtureRoot(
  configured: string | undefined,
  options?: FixtureRootOptions,
): FixtureRootPaths;

export interface RunFixtureServerOptions<T> {
  configured?: string | undefined;
  start: (paths: { root: string; home: string }) => Promise<T>;
  options?: FixtureRootOptions;
  onHook?: (event: 'exit' | 'SIGTERM' | 'SIGINT', handler: () => void) => void;
  onExit?: (code: number) => void;
}

export interface RunningFixtureServer<T> extends FixtureRootPaths {
  server: T;
  cleanup: () => void;
  shutdown: () => Promise<void>;
}

export function runFixtureServer<T>(
  options: RunFixtureServerOptions<T>,
): Promise<RunningFixtureServer<T>>;
