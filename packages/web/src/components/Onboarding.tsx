import { useMemo, useState, type ReactNode } from 'react';
import type { BootstrapResponse, OnboardingRequest, ProbeResultDto, ProviderPreset } from '@cra2/protocol';
import { ApiClientError, api } from '../api';

export interface OnboardingProps {
  bootstrap: BootstrapResponse;
  onComplete(): Promise<void>;
}

const STEPS = ['选择供应商', 'API Key 与存储方式', '默认模型', '测试并启动'];

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function presetToModels(preset: ProviderPreset): Array<{ name: string; thinking?: { selected: string; levels: string[] } }> {
  return preset.models.map((model) => ({
    name: model.name,
    ...(model.thinking !== undefined ? { thinking: model.thinking } : {}),
  }));
}

export function Onboarding({ bootstrap, onComplete }: OnboardingProps): ReactNode {
  const presets = bootstrap.presets;
  const [step, setStep] = useState(0);
  const [presetId, setPresetId] = useState<string>(presets[0]?.id ?? 'custom');
  const [customName, setCustomName] = useState('');
  const [customBaseUrl, setCustomBaseUrl] = useState('https://api.example.com/v1');
  const [baseUrl, setBaseUrl] = useState(presets[0]?.base_url ?? '');
  const [apiKey, setApiKey] = useState('');
  const [storage, setStorage] = useState<'plain' | 'env'>('plain');
  const [modelName, setModelName] = useState(presets[0]?.models[0]?.name ?? '');
  const [customModelName, setCustomModelName] = useState('');
  const [saved, setSaved] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [probe, setProbe] = useState<ProbeResultDto | null>(null);

  const preset = useMemo(() => presets.find((item) => item.id === presetId), [presets, presetId]);
  const providerName = preset !== undefined ? preset.name : customName.trim();
  const providerBaseUrl = preset !== undefined ? baseUrl : customBaseUrl.trim();
  const selectedModel = preset !== undefined ? modelName : customModelName.trim();
  const modelRef = providerName !== '' && selectedModel !== '' ? `${providerName}/${selectedModel}` : '';

  function selectPreset(id: string): void {
    setPresetId(id);
    setSaved(false);
    setProbe(null);
    const next = presets.find((item) => item.id === id);
    if (next !== undefined) {
      setBaseUrl(next.base_url);
      setModelName(next.models[0]?.name ?? '');
    }
  }

  function buildRequest(): OnboardingRequest {
    if (providerName === '') {
      throw new Error('请填写供应商名称');
    }
    if (providerName.includes('/')) {
      throw new Error('供应商名称不能包含 "/"');
    }
    if (providerBaseUrl === '') {
      throw new Error('请填写 Base URL');
    }
    if (apiKey.trim() === '') {
      throw new Error('请填写 API Key');
    }
    if (selectedModel === '') {
      throw new Error('请选择或填写默认模型');
    }
    const models =
      preset !== undefined
        ? presetToModels(preset)
        : [{ name: selectedModel }];
    if (!models.some((model) => model.name === selectedModel)) {
      models.push({ name: selectedModel });
    }
    return {
      provider: {
        ...(preset !== undefined ? { preset_id: preset.id } : {}),
        name: providerName,
        base_url: providerBaseUrl,
        models: models.map((model) => ({
          name: model.name,
          ...(model.thinking !== undefined
            ? {
                thinking: {
                  selected: model.thinking.selected as never,
                  levels: model.thinking.levels as never,
                },
              }
            : {}),
        })),
        api_key: apiKey.trim(),
      },
      default: `${providerName}/${selectedModel}`,
      api_key_storage: storage,
    };
  }

  async function ensureSaved(): Promise<void> {
    const request = buildRequest();
    setBusy(true);
    setError(null);
    try {
      await api.onboarding(request);
      setSaved(true);
    } catch (err) {
      setError(errorText(err));
      throw err;
    } finally {
      setBusy(false);
    }
  }

  async function handleTest(): Promise<void> {
    setProbe(null);
    try {
      await ensureSaved();
      setBusy(true);
      const result = await api.testConfig({ modelRef });
      setProbe(result);
    } catch (err) {
      if (err instanceof ApiClientError) {
        setError(errorText(err));
      }
    } finally {
      setBusy(false);
    }
  }

  async function handleFinish(): Promise<void> {
    try {
      await ensureSaved();
      await onComplete();
    } catch {
      // Error already surfaced by ensureSaved.
    }
  }

  const canNext =
    (step === 0 && (preset !== undefined || (customName.trim() !== '' && customBaseUrl.trim() !== ''))) ||
    (step === 1 && apiKey.trim() !== '') ||
    (step === 2 && selectedModel !== '') ||
    step === 3;

  return (
    <div className="onboarding" data-testid="onboarding">
      <div className="onboarding-card">
        <div className="onboarding-head">
          <div className="brand-mark large">C</div>
          <div>
            <h1>欢迎使用 code-review-agent2</h1>
            <p className="muted">首次启动需要配置模型供应商。API Key 仅保存在本机，界面只显示掩码。</p>
          </div>
        </div>
        <ol className="wizard-steps">
          {STEPS.map((label, index) => (
            <li key={label} className={index === step ? 'active' : index < step ? 'done' : ''}>
              <span className="step-index">{index + 1}</span>
              {label}
            </li>
          ))}
        </ol>

        {error !== null && (
          <div className="alert error" role="alert">
            {error}
          </div>
        )}

        {step === 0 && (
          <div className="wizard-panel">
            <label className="field-label" htmlFor="preset-select">
              供应商预设
            </label>
            <select
              id="preset-select"
              className="input"
              data-testid="onboarding-preset"
              value={presetId}
              onChange={(event) => selectPreset(event.target.value)}
            >
              {presets.map((item) => (
                <option key={item.id} value={item.id}>
                  {item.name}
                </option>
              ))}
              <option value="custom">自定义供应商</option>
            </select>
            {preset !== undefined ? (
              <p className="muted">
                {preset.thinking_note ??
                  `预填模型：${preset.models.map((model) => model.name).join('、')}；Base URL 与模型均可在下方或设置页修改。`}
              </p>
            ) : (
              <div className="form-grid">
                <label className="field">
                  <span>供应商名称</span>
                  <input
                    className="input"
                    aria-label="供应商名称"
                    value={customName}
                    onChange={(event) => setCustomName(event.target.value)}
                    placeholder="例如 MyProvider"
                  />
                </label>
                <label className="field">
                  <span>Base URL</span>
                  <input
                    className="input"
                    aria-label="Base URL"
                    value={customBaseUrl}
                    onChange={(event) => setCustomBaseUrl(event.target.value)}
                  />
                </label>
              </div>
            )}
          </div>
        )}

        {step === 1 && (
          <div className="wizard-panel">
            <label className="field">
              <span>API Key（掩码输入）</span>
              <input
                className="input"
                type="password"
                data-testid="onboarding-key"
                autoComplete="off"
                value={apiKey}
                onChange={(event) => {
                  setApiKey(event.target.value);
                  setSaved(false);
                }}
                placeholder="粘贴供应商 API Key"
              />
            </label>
            <fieldset className="radio-group">
              <legend>存储方式</legend>
              <label className="radio-label">
                <input
                  type="radio"
                  name="key-storage"
                  value="plain"
                  checked={storage === 'plain'}
                  onChange={() => setStorage('plain')}
                />
                明文保存在 models.json（仅本机）
              </label>
              <label className="radio-label">
                <input
                  type="radio"
                  name="key-storage"
                  value="env"
                  checked={storage === 'env'}
                  onChange={() => setStorage('env')}
                />
                写入环境变量（登记到 env-vars.json，不保存明文）
              </label>
            </fieldset>
            {preset !== undefined && (
              <label className="field">
                <span>Base URL（可按需修改）</span>
                <input
                  className="input"
                  aria-label="Base URL"
                  value={baseUrl}
                  onChange={(event) => setBaseUrl(event.target.value)}
                />
              </label>
            )}
          </div>
        )}

        {step === 2 && (
          <div className="wizard-panel">
            {preset !== undefined ? (
              <>
                <label className="field">
                  <span>默认模型</span>
                  <select
                    className="input"
                    data-testid="onboarding-model"
                    value={modelName}
                    onChange={(event) => setModelName(event.target.value)}
                  >
                    {preset.models.map((model) => (
                      <option key={model.name} value={model.name}>
                        {model.name}
                        {model.thinking_note !== undefined ? ` — ${model.thinking_note}` : ''}
                      </option>
                    ))}
                  </select>
                </label>
                <p className="muted">模型引用：{modelRef || '—'}</p>
              </>
            ) : (
              <label className="field">
                <span>默认模型名称</span>
                <input
                  className="input"
                  data-testid="onboarding-model"
                  value={customModelName}
                  onChange={(event) => setCustomModelName(event.target.value)}
                  placeholder="例如 my-model"
                />
              </label>
            )}
          </div>
        )}

        {step === 3 && (
          <div className="wizard-panel">
            <div className="summary-card">
              <div>
                <span className="muted">供应商</span>
                <strong>{providerName}</strong>
              </div>
              <div>
                <span className="muted">Base URL</span>
                <strong>{providerBaseUrl}</strong>
              </div>
              <div>
                <span className="muted">默认模型</span>
                <strong>{modelRef}</strong>
              </div>
              <div>
                <span className="muted">Key 存储</span>
                <strong>{storage === 'plain' ? '明文（models.json）' : '环境变量（env-vars.json 登记）'}</strong>
              </div>
            </div>
            <div className="probe-row">
              <button type="button" className="btn" data-testid="onboarding-test" disabled={busy} onClick={() => void handleTest()}>
                {busy ? '测试中…' : '测试连接（可选）'}
              </button>
              {probe !== null && (
                <span className={`badge probe-${probe.status}`} data-testid="probe-result">
                  {probe.status === 'ok'
                    ? '连通性测试通过'
                    : probe.status === 'auth'
                      ? `认证失败：${probe.detail}`
                      : probe.status === 'timeout'
                        ? `连接超时：${probe.detail}`
                        : `测试失败：${probe.detail}`}
                </span>
              )}
              {saved && probe === null && <span className="muted">配置已保存</span>}
            </div>
          </div>
        )}

        <div className="wizard-actions">
          <button
            type="button"
            className="btn"
            disabled={step === 0 || busy}
            onClick={() => {
              setError(null);
              setStep((value) => Math.max(0, value - 1));
            }}
          >
            上一步
          </button>
          <span className="spacer" />
          {step < STEPS.length - 1 ? (
            <button
              type="button"
              className="btn primary"
              data-testid="onboarding-next"
              disabled={!canNext || busy}
              onClick={() => {
                setError(null);
                setStep((value) => Math.min(STEPS.length - 1, value + 1));
              }}
            >
              下一步
            </button>
          ) : (
            <button
              type="button"
              className="btn primary"
              data-testid="onboarding-finish"
              disabled={busy}
              onClick={() => void handleFinish()}
            >
              {busy ? '保存中…' : '完成并进入'}
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
