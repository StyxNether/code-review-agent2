import { describe, expect, expectTypeOf, it } from 'vitest';
import { createCore, createStorage } from '../src/index.js';
import type {
  ContextBuilder,
  CoreOptions,
  CoreRuntime,
  CoreRuntimePort,
  Storage,
  TaskResult,
  TaskRunInput,
  TaskRuntime,
  TaskRuntimeOptions,
  TaskToolEvent,
  ToolDef,
  ToolExecutor,
} from '../src/index.js';
import { makeTempDir } from './helpers.js';

describe('CoreRuntimePort v1 contract (Design §19.1)', () => {
  it('exports CoreRuntimePort as an alias of CoreRuntime from the package root', async () => {
    expectTypeOf<CoreRuntimePort>().toEqualTypeOf<CoreRuntime>();
    expectTypeOf(createCore).returns.toEqualTypeOf<Promise<CoreRuntimePort>>();

    const appHome = makeTempDir('contracts-core');
    const core: CoreRuntimePort = await createCore({ appHome, env: {} });
    try {
      expect(core.config.paths.appHome).toBe(appHome);
      expect(typeof core.createTaskRuntime).toBe('function');
      expect(typeof core.llm.listProviderModels).toBe('function');
      expect(core.storage.current).toBeDefined();
      expect(core.context.buildRequest).toBeTypeOf('function');
      expect(core.tools.executor.execute).toBeTypeOf('function');
    } finally {
      await core.close();
    }
  });

  it('documents the optional artifact cleanup diagnostic callback (Design §19.1)', () => {
    expectTypeOf<CoreOptions['onArtifactCleanupError']>().toEqualTypeOf<
      ((info: { sessionId: string; path: string; error: unknown }) => void) | undefined
    >();
  });

  it('matches the documented TaskRuntime type signatures', () => {
    expectTypeOf<TaskRunInput['tools']>().toEqualTypeOf<ToolDef[] | undefined>();
    expectTypeOf<TaskResult['toolEvents']>().toEqualTypeOf<TaskToolEvent[]>();
    expectTypeOf<TaskRuntime['runTask']>().parameter(0).toEqualTypeOf<TaskRunInput>();
    expectTypeOf<TaskRuntime['runTask']>().returns.toEqualTypeOf<Promise<TaskResult>>();
    expectTypeOf<TaskRuntimeOptions['storage']>().toEqualTypeOf<
      Storage | { readonly current?: Storage } | undefined
    >();
    expectTypeOf<TaskRuntimeOptions['context']>().toEqualTypeOf<ContextBuilder | undefined>();
    expectTypeOf<TaskRuntimeOptions['tools']>().toEqualTypeOf<readonly ToolDef[] | undefined>();
    expectTypeOf<TaskRuntimeOptions['executor']>().toEqualTypeOf<ToolExecutor | undefined>();
    expectTypeOf<TaskResult['finishReason']>().toEqualTypeOf<
      'stop' | 'max_rounds' | 'cancelled' | 'error'
    >();
    expect(typeof createCore).toBe('function');
  });

  it('passes recoverOnOpen through createCore to storage opening', async () => {
    const appHome = makeTempDir('contracts-recover');
    const first = createStorage({ dataDir: appHome, recoverOnOpen: false });
    let sessionId = '';
    let runId = '';
    try {
      const session = await first.sessions.createSession({ modelRef: 'P/m', permissionMode: 'auto' });
      sessionId = session.id;
      const run = await first.sessions.createRun({
        sessionId,
        kind: 'chat',
        model: 'P/m',
        permissionMode: 'auto',
      });
      runId = run.id;
    } finally {
      first.close();
    }

    const withoutRecovery = await createCore({ appHome, env: {}, recoverOnOpen: false });
    try {
      expect(withoutRecovery.storage.current.sessions.getRun(runId)?.status).toBe('running');
      expect(withoutRecovery.storage.current.sessionRecovery.interruptedRuns).toEqual([]);
    } finally {
      await withoutRecovery.close();
    }

    const withRecovery = await createCore({ appHome, env: {} });
    try {
      expect(withRecovery.storage.current.sessions.getRun(runId)?.status).toBe('interrupted');
    } finally {
      await withRecovery.close();
    }
  });
});
