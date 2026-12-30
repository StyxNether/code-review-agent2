import type { OnboardingRequest, ProbeResultDto } from '@cra2/protocol';
import { ApiClientError } from './api';

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

export interface OnboardingActionDeps {
  buildRequest: () => OnboardingRequest;
  save: (request: OnboardingRequest) => Promise<unknown>;
  test: (modelRef: string) => Promise<ProbeResultDto>;
  complete: () => Promise<void>;
  getModelRef: () => string;
  setError: (message: string | null) => void;
  setBusy: (busy: boolean) => void;
  setSaved: (saved: boolean) => void;
  setProbe: (probe: ProbeResultDto | null) => void;
}

/** Builds and saves onboarding config; validation and network errors surface via setError. */
export async function ensureOnboardingSaved(deps: OnboardingActionDeps): Promise<boolean> {
  deps.setError(null);
  deps.setSaved(false);
  deps.setBusy(true);
  try {
    const request = deps.buildRequest();
    await deps.save(request);
    deps.setSaved(true);
    return true;
  } catch (error) {
    deps.setError(errorText(error));
    return false;
  } finally {
    deps.setBusy(false);
  }
}

/** Saves config (if needed) then probes the selected model; never swallows errors. */
export async function testOnboardingConnection(deps: OnboardingActionDeps): Promise<void> {
  deps.setProbe(null);
  deps.setError(null);
  const saved = await ensureOnboardingSaved(deps);
  if (!saved) {
    return;
  }
  deps.setBusy(true);
  try {
    const result = await deps.test(deps.getModelRef());
    deps.setProbe(result);
  } catch (error) {
    deps.setError(errorText(error));
  } finally {
    deps.setBusy(false);
  }
}

/** Saves config then completes onboarding; any error is shown to the user. */
export async function finishOnboarding(deps: OnboardingActionDeps): Promise<void> {
  const saved = await ensureOnboardingSaved(deps);
  if (!saved) {
    return;
  }
  try {
    await deps.complete();
  } catch (error) {
    deps.setError(errorText(error));
  }
}
