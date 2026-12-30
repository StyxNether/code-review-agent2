export const E2E_HOME_PREFIX: string;

export interface FixtureRootOptions {
  tmpDir?: string;
  pid?: number;
  platform?: NodeJS.Platform;
  log?: (text: string) => void;
}

export interface FixtureRootPaths {
  root: string;
  home: string;
  source: 'env' | 'created';
}

export function isSafeE2EHomeRoot(
  candidate: unknown,
  options?: Pick<FixtureRootOptions, 'tmpDir' | 'platform'>,
): boolean;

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
