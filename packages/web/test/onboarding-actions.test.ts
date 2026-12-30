import { describe, expect, it } from 'vitest';
import type { OnboardingRequest, ProbeResultDto } from '@cra2/protocol';
import {
  ensureOnboardingSaved,
  finishOnboarding,
  testOnboardingConnection,
  type OnboardingActionDeps,
} from '../src/onboarding-actions';

const REQUEST: OnboardingRequest = {
  provider: {
    name: 'Custom',
    base_url: 'https://api.example.test/v1',
    models: ['m'],
    api_key: 'sk-test',
  },
  default: 'Custom/m',
  api_key_storage: 'plain',
};

function setup(overrides: Partial<OnboardingActionDeps> = {}): {
  deps: OnboardingActionDeps;
  state: { error: string | null; busy: boolean; saved: boolean; probe: ProbeResultDto | null };
  calls: string[];
} {
  const state = { error: null as string | null, busy: false, saved: false, probe: null as ProbeResultDto | null };
  const calls: string[] = [];
  const deps: OnboardingActionDeps = {
    buildRequest: () => {
      calls.push('build');
      return REQUEST;
    },
    save: async () => {
      calls.push('save');
    },
    test: async () => {
      calls.push('test');
      return { status: 'ok', detail: '', model: 'm', modelRef: 'Custom/m' };
    },
    complete: async () => {
      calls.push('complete');
    },
    getModelRef: () => 'Custom/m',
    setError: (value) => {
      state.error = value;
    },
    setBusy: (value) => {
      state.busy = value;
    },
    setSaved: (value) => {
      state.saved = value;
    },
    setProbe: (value) => {
      state.probe = value;
    },
    ...overrides,
  };
  return { deps, state, calls };
}

describe('onboarding actions', () => {
  it('surfaces buildRequest validation errors instead of silently swallowing them', async () => {
    const { deps, state, calls } = setup({
      buildRequest: () => {
        throw new Error('供应商名称不能包含 "/"');
      },
    });
    const saved = await ensureOnboardingSaved(deps);
    expect(saved).toBe(false);
    expect(state.error).toBe('供应商名称不能包含 "/"');
    expect(state.busy).toBe(false);
    expect(calls).not.toContain('save');

    const testRun = setup({
      buildRequest: () => {
        throw new Error('请填写 Base URL');
      },
    });
    await testOnboardingConnection(testRun.deps);
    expect(testRun.state.error).toBe('请填写 Base URL');
    expect(testRun.calls).not.toContain('test');

    const finishRun = setup({
      buildRequest: () => {
        throw new Error('请填写 Base URL');
      },
    });
    await finishOnboarding(finishRun.deps);
    expect(finishRun.state.error).toBe('请填写 Base URL');
    expect(finishRun.calls).not.toContain('complete');
  });

  it('shows non-ApiClientError probe failures and completion failures', async () => {
    const probeRun = setup({
      test: async () => {
        throw new TypeError('Failed to fetch');
      },
    });
    await testOnboardingConnection(probeRun.deps);
    expect(probeRun.state.error).toBe('Failed to fetch');
    expect(probeRun.state.saved).toBe(true);
    expect(probeRun.state.probe).toBeNull();
    expect(probeRun.state.busy).toBe(false);

    const finishRun = setup({
      complete: async () => {
        throw new Error('状态刷新失败');
      },
    });
    await finishOnboarding(finishRun.deps);
    expect(finishRun.state.error).toBe('状态刷新失败');
    expect(finishRun.state.saved).toBe(true);
    expect(finishRun.state.busy).toBe(false);
  });

  it('keeps the successful save → test / finish flow intact', async () => {
    const probeRun = setup();
    await testOnboardingConnection(probeRun.deps);
    expect(probeRun.state.error).toBeNull();
    expect(probeRun.state.saved).toBe(true);
    expect(probeRun.state.probe?.status).toBe('ok');
    expect(probeRun.calls).toEqual(['build', 'save', 'test']);

    const finishRun = setup();
    await finishOnboarding(finishRun.deps);
    expect(finishRun.state.error).toBeNull();
    expect(finishRun.calls).toEqual(['build', 'save', 'complete']);
  });
});
