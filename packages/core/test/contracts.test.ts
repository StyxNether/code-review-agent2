import { describe, expect, expectTypeOf, it } from 'vitest';
import { createCore } from '../src/index.js';
import type {
  ContextBuilder,
  CoreRuntime,
  CoreRuntimePort,
  Storage,
  TaskResult,
  TaskRunInput,
  TaskRuntime,
  TaskRuntimeOptions,
  TaskToolEvent,
  ToolDef,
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
      expect(core.storage.current).toBeDefined();
      expect(core.context.buildRequest).toBeTypeOf('function');
    } finally {
      await core.close();
    }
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
    expectTypeOf<TaskResult['finishReason']>().toEqualTypeOf<
      'stop' | 'max_rounds' | 'cancelled' | 'error'
    >();
    expect(typeof createCore).toBe('function');
  });
});
