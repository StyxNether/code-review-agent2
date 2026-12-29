import { randomUUID } from 'node:crypto';
import {
  closeSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { z } from 'zod';

export const SERVER_LOCK_FILENAME = 'server.lock';

const ServerLockSchema = z.object({
  instanceId: z.string().min(1),
  pid: z.number().int().positive(),
  host: z.string().min(1),
  port: z.number().int().min(0),
  startedAt: z.string().min(1),
});

export type ServerLock = z.infer<typeof ServerLockSchema>;

/** Path of the running-server marker inside the resolved app data directory. */
export function serverLockPath(appHome: string): string {
  return path.join(path.resolve(appHome), SERVER_LOCK_FILENAME);
}

/** Reads and validates the lock file; corrupt or missing files yield undefined. */
export function readServerLock(appHome: string): ServerLock | undefined {
  try {
    const raw = JSON.parse(readFileSync(serverLockPath(appHome), 'utf8')) as unknown;
    const parsed = ServerLockSchema.safeParse(raw);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

/** True when a process with the given pid exists (EPERM still means alive). */
export function isProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) {
    return false;
  }
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/**
 * Returns the active server marker when its owning process is still alive.
 * Stale locks (dead pid) and corrupt files are treated as not running; the
 * caller decides whether to clean them up.
 */
export function getRunningServer(appHome: string): ServerLock | undefined {
  const lock = readServerLock(appHome);
  if (lock === undefined) {
    return undefined;
  }
  return isProcessAlive(lock.pid) ? lock : undefined;
}

export interface AcquireServerLockInput {
  appHome: string;
  host: string;
  port: number;
  /** Injected pid/aliveness hooks for tests. */
  pid?: number;
  isAlive?: (pid: number) => boolean;
  now?: () => Date;
}

export interface ServerLockHandle {
  readonly lock: ServerLock;
  readonly path: string;
  /** Updates host/port after the socket is bound (keeps the same instance id). */
  update(patch: { host?: string; port?: number }): ServerLock;
  release(): void;
}

/** Thrown when another live process already owns the data directory marker. */
export class ServerLockError extends Error {
  readonly lock: ServerLock;

  constructor(lock: ServerLock) {
    super(
      `数据目录已被另一个 cra2 服务进程占用（pid ${String(lock.pid)}，端口 ${String(lock.port)}）；请先停止该服务后重试。`,
    );
    this.name = 'ServerLockError';
    this.lock = lock;
  }
}

function writeAll(fd: number, text: string): void {
  writeFileSync(fd, text, { encoding: 'utf8' });
}

/**
 * Creates the running-server marker for `appHome`. Uses an exclusive create
 * (`wx`) so two concurrent starters cannot both win; a live owner (including
 * the same pid) is refused, while stale/corrupt markers are removed and the
 * exclusive create is retried.
 */
export function acquireServerLock(input: AcquireServerLockInput): ServerLockHandle {
  const appHome = path.resolve(input.appHome);
  const isAlive = input.isAlive ?? isProcessAlive;
  const pid = input.pid ?? process.pid;
  mkdirSync(appHome, { recursive: true });
  const lockPath = serverLockPath(appHome);
  const lock: ServerLock = {
    instanceId: randomUUID(),
    pid,
    host: input.host,
    port: input.port,
    startedAt: (input.now ?? (() => new Date()))().toISOString(),
  };
  const serialized = `${JSON.stringify(lock, null, 2)}\n`;

  let acquired = false;
  for (let attempt = 0; attempt < 3 && !acquired; attempt += 1) {
    try {
      const fd = openSync(lockPath, 'wx', 0o600);
      try {
        writeAll(fd, serialized);
      } finally {
        closeSync(fd);
      }
      acquired = true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      const existing = readServerLock(appHome);
      if (existing !== undefined && isAlive(existing.pid)) {
        throw new ServerLockError(existing);
      }
      // Stale (dead pid) or corrupt marker: remove and retry the exclusive create.
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Another process may have removed/replaced it; the retry re-checks EEXIST.
      }
    }
  }
  if (!acquired) {
    const existing = readServerLock(appHome);
    if (existing !== undefined) {
      throw new ServerLockError(existing);
    }
    throw new Error(`无法获取服务锁：${lockPath}`);
  }

  let released = false;
  return {
    lock,
    path: lockPath,
    update(patch) {
      const current = readServerLock(appHome);
      if (current === undefined || current.instanceId !== lock.instanceId) {
        throw new Error('服务锁已被其他进程替换，无法更新端口信息。');
      }
      lock.host = patch.host ?? lock.host;
      lock.port = patch.port ?? lock.port;
      const content = `${JSON.stringify(lock, null, 2)}\n`;
      const temp = `${lockPath}.tmp-${lock.instanceId}`;
      try {
        writeFileSync(temp, content, { encoding: 'utf8', mode: 0o600 });
        renameSync(temp, lockPath);
      } catch {
        try {
          rmSync(temp, { force: true });
        } catch {
          // Ignore temp cleanup failure.
        }
        // On some Windows filesystems rename-over-existing can fail; the
        // marker is already owned by this process, so an in-place write is safe.
        writeFileSync(lockPath, content, 'utf8');
      }
      return { ...lock };
    },
    release() {
      if (released) {
        return;
      }
      released = true;
      const current = readServerLock(appHome);
      if (current === undefined || current.instanceId !== lock.instanceId) {
        return;
      }
      try {
        rmSync(lockPath, { force: true });
      } catch {
        // Best-effort cleanup during shutdown; a stale marker is detected by pid.
      }
    },
  };
}
