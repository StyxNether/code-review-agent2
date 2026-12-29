import { useEffect, useMemo, useState, type ReactNode } from 'react';
import type {
  ConfigSnapshot,
  ConfigWriteRequest,
  ModelEntry,
  PermissionMode,
  ProviderConfigWrite,
  Settings,
} from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import { diffSettings, isSettingsPatchEmpty } from '../settings-patch';

interface ProviderDraft {
  name: string;
  baseUrl: string;
  modelsJson: string;
  apiKey: string;
  clearKey: boolean;
}

function errorText(error: unknown): string {
  if (error instanceof ApiClientError) {
    return error.message;
  }
  return error instanceof Error ? error.message : String(error);
}

function draftFromSnapshot(snapshot: ConfigSnapshot): ProviderDraft[] {
  return (snapshot.models?.providers ?? []).map((provider) => ({
    name: provider.name,
    baseUrl: provider.base_url,
    modelsJson: JSON.stringify(provider.models, null, 2),
    apiKey: '',
    clearKey: false,
  }));
}

export interface SettingsPageProps {
  onSaved(snapshot: ConfigSnapshot): void;
}

export function SettingsPage({ onSaved }: SettingsPageProps): ReactNode {
  const [snapshot, setSnapshot] = useState<ConfigSnapshot | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [initialSettings, setInitialSettings] = useState<Settings | null>(null);
  const [providers, setProviders] = useState<ProviderDraft[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newProviderName, setNewProviderName] = useState('');
  const [newProviderBaseUrl, setNewProviderBaseUrl] = useState('');
  const [newProviderModels, setNewProviderModels] = useState('["new-model"]');

  function sync(next: ConfigSnapshot): void {
    setSnapshot(next);
    setSettings(next.settings);
    setInitialSettings(next.settings);
    setDefaultModel(next.models?.default ?? '');
    setProviders(draftFromSnapshot(next));
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = await api.getConfig();
        if (!cancelled) {
          sync(next);
        }
      } catch (err) {
        if (!cancelled) {
          setError(errorText(err));
        }
      }
    })();
    return () => {
      cancelled = true;
    };
  }, []);

  const defaultModelOptions = useMemo(() => {
    const refs: string[] = [];
    for (const provider of providers) {
      try {
        const parsed = JSON.parse(provider.modelsJson) as unknown;
        if (Array.isArray(parsed)) {
          for (const entry of parsed) {
            const name =
              typeof entry === 'string'
                ? entry
                : typeof entry === 'object' && entry !== null && typeof (entry as { name?: unknown }).name === 'string'
                  ? (entry as { name: string }).name
                  : undefined;
            if (name !== undefined && name !== '') {
              const ref = `${provider.name}/${name}`;
              if (!refs.includes(ref)) {
                refs.push(ref);
              }
            }
          }
        }
      } catch {
        // Invalid draft JSON is reported when saving.
      }
    }
    if (defaultModel !== '' && !refs.includes(defaultModel)) {
      refs.unshift(defaultModel);
    }
    return refs;
  }, [providers, defaultModel]);

  function handleAddProvider(): void {
    const name = newProviderName.trim();
    if (name === '' || name.includes('/')) {
      setError('供应商名称不能为空且不能包含 "/"');
      return;
    }
    if (providers.some((provider) => provider.name === name)) {
      setError(`供应商 ${name} 已存在`);
      return;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(newProviderModels);
    } catch {
      setError('模型清单必须是合法 JSON 数组');
      return;
    }
    if (!Array.isArray(parsed) || parsed.length === 0) {
      setError('模型清单必须是非空 JSON 数组');
      return;
    }
    setProviders((prev) => [
      ...prev,
      {
        name,
        baseUrl: newProviderBaseUrl.trim() === '' ? 'https://api.example.com/v1' : newProviderBaseUrl.trim(),
        modelsJson: JSON.stringify(parsed, null, 2),
        apiKey: '',
        clearKey: false,
      },
    ]);
    if (defaultModel === '') {
      const first: unknown = parsed[0];
      const modelName =
        typeof first === 'string'
          ? first
          : typeof first === 'object' && first !== null && typeof (first as { name?: unknown }).name === 'string'
            ? (first as { name: string }).name
            : '';
      if (modelName !== '') {
        setDefaultModel(`${name}/${modelName}`);
      }
    }
    setNewProviderName('');
    setNewProviderBaseUrl('');
    setNewProviderModels('["new-model"]');
    setError(null);
  }

  async function saveSettings(): Promise<void> {
    if (settings === null) {
      return;
    }
    setError(null);
    setNotice(null);
    const patch = diffSettings(initialSettings ?? settings, settings);
    if (isSettingsPatchEmpty(patch)) {
      setNotice('设置未变化');
      return;
    }
    setBusy(true);
    try {
      const request: ConfigWriteRequest = { settings: patch };
      const result = await api.putConfig(request);
      sync(result);
      onSaved(result);
      setNotice('设置已保存');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveModels(): Promise<void> {
    if (providers.length === 0) {
      setError('至少需要一个模型供应商，请先添加供应商或完成引导');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payloadProviders: ProviderConfigWrite[] = providers.map((provider) => {
        let parsed: unknown;
        try {
          parsed = JSON.parse(provider.modelsJson);
        } catch {
          throw new Error(`供应商 ${provider.name} 的模型清单不是合法 JSON`);
        }
        if (!Array.isArray(parsed)) {
          throw new Error(`供应商 ${provider.name} 的模型清单必须是 JSON 数组`);
        }
        const apiKeyField = provider.clearKey
          ? { api_key: null }
          : provider.apiKey.trim() !== ''
            ? { api_key: provider.apiKey.trim() }
            : {};
        return {
          name: provider.name,
          base_url: provider.baseUrl.trim(),
          models: parsed as ModelEntry[],
          ...apiKeyField,
        };
      });
      const request: ConfigWriteRequest = {
        models: { default: defaultModel, providers: payloadProviders },
      };
      const result = await api.putConfig(request);
      sync(result);
      onSaved(result);
      setNotice('模型配置已保存');
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function saveProviderEnvKey(provider: ProviderDraft): Promise<void> {
    if (provider.apiKey.trim() === '') {
      setError('请先在该供应商的 API Key 输入框填写要写入环境变量的 key');
      return;
    }
    if (
      !window.confirm(
        `将 ${provider.name} 的 API Key 写入环境变量并登记到 env-vars.json（不写入 models.json，并清除 models.json 中的明文 key）？`,
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const result = await api.setEnvKey({ provider: provider.name, api_key: provider.apiKey.trim() });
      sync(result.config);
      onSaved(result.config);
      setNotice(`已写入环境变量 ${result.envVar}（models.json 中的明文 key 已清除）`);
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  async function importLegacy(): Promise<void> {
    if (
      !window.confirm(
        '将读取旧 ~/.cra/models.json 并覆盖当前 models.json（覆盖前自动保留 .bak 备份）；继续？',
      )
    ) {
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      // Overwrite is explicit via the confirmation above so the action works
      // even though entering Settings implies models.json already exists.
      const result = await api.importLegacy(true);
      setNotice(
        result.imported
          ? `已导入旧配置（${String(result.providers)} 个供应商，默认模型 ${result.defaultModel ?? '—'}）`
          : `未导入：${result.reason ?? '未知原因'}`,
      );
      if (result.imported) {
        const next = await api.getConfig();
        sync(next);
        onSaved(next);
      }
    } catch (err) {
      setError(errorText(err));
    } finally {
      setBusy(false);
    }
  }

  function updateProvider(index: number, patch: Partial<ProviderDraft>): void {
    setProviders((prev) => prev.map((item, itemIndex) => (itemIndex === index ? { ...item, ...patch } : item)));
  }

  if (snapshot === null || settings === null) {
    return (
      <div className="page">
        <h1>设置</h1>
        {error !== null ? <div className="alert error">{error}</div> : <div className="loading">加载配置中…</div>}
      </div>
    );
  }

  return (
    <div className="page settings-page" data-testid="settings-page">
      <div className="page-head">
        <h1>设置</h1>
        <span className="muted">数据目录：{snapshot.data_dir}</span>
      </div>
      {notice !== null && (
        <div className="alert success" role="status">
          {notice}
        </div>
      )}
      {error !== null && (
        <div className="alert error" role="alert">
          {error}
        </div>
      )}
      {snapshot.config_errors.length > 0 && (
        <div className="alert warning">
          {snapshot.config_errors.map((item) => (
            <div key={item}>{item}</div>
          ))}
        </div>
      )}

      <section className="card">
        <h2>通用设置</h2>
        <div className="form-grid">
          <label className="field">
            <span>默认权限模式</span>
            <select
              className="input"
              aria-label="默认权限模式"
              value={settings.permissionMode}
              onChange={(event) =>
                setSettings({ ...settings, permissionMode: event.target.value as PermissionMode })
              }
            >
              <option value="ask">ask（变更前确认）</option>
              <option value="auto">auto（风险审批）</option>
              <option value="full">full（完全访问）</option>
            </select>
          </label>
          <label className="field">
            <span>上下文压缩阈值（0–1）</span>
            <input
              className="input"
              type="number"
              min="0.1"
              max="1"
              step="0.05"
              aria-label="上下文压缩阈值"
              value={settings.compaction.threshold}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  compaction: { ...settings.compaction, threshold: Number(event.target.value) },
                })
              }
            />
          </label>
          <label className="field">
            <span>命令超时（毫秒）</span>
            <input
              className="input"
              type="number"
              min="1"
              max="600000"
              step="1000"
              aria-label="命令超时"
              value={settings.command.timeoutMs}
              onChange={(event) =>
                setSettings({
                  ...settings,
                  command: { ...settings.command, timeoutMs: Number(event.target.value) },
                })
              }
            />
          </label>
          <label className="field">
            <span>默认轮次 / 上限</span>
            <div className="inline-pair">
              <input
                className="input"
                type="number"
                min="1"
                max="50"
                aria-label="默认轮次"
                value={settings.rounds.default}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    rounds: { ...settings.rounds, default: Number(event.target.value) },
                  })
                }
              />
              <input
                className="input"
                type="number"
                min="1"
                max="50"
                aria-label="轮次上限"
                value={settings.rounds.limit}
                onChange={(event) =>
                  setSettings({
                    ...settings,
                    rounds: { ...settings.rounds, limit: Number(event.target.value) },
                  })
                }
              />
            </div>
          </label>
          <label className="checkbox-label field">
            <input
              type="checkbox"
              checked={settings.memory.enabled}
              onChange={(event) =>
                setSettings({ ...settings, memory: { ...settings.memory, enabled: event.target.checked } })
              }
            />
            启用长期记忆（SQLite + FTS5）
          </label>
        </div>
        <div className="card-actions">
          <button type="button" className="btn primary" data-testid="settings-save" disabled={busy} onClick={() => void saveSettings()}>
            保存设置
          </button>
        </div>
      </section>

      <section className="card">
        <div className="card-head">
          <h2>模型供应商</h2>
          <button type="button" className="btn" disabled={busy} onClick={() => void importLegacy()}>
            导入旧 ~/.cra 配置
          </button>
        </div>
        {snapshot.models === null && providers.length === 0 && (
          <div className="muted">尚未配置模型。请在下方添加供应商，或完成引导 / 导入旧配置。</div>
        )}
        {providers.length > 0 && (
          <label className="field">
              <span>默认模型</span>
              <select
                className="input"
                aria-label="默认模型"
                value={defaultModel}
                onChange={(event) => setDefaultModel(event.target.value)}
              >
                {defaultModelOptions.map((ref) => (
                  <option key={ref} value={ref}>
                    {ref}
                  </option>
                ))}
              </select>
          </label>
        )}
        {providers.map((provider, index) => {
              const viewed = snapshot.models?.providers.find((item) => item.name === provider.name);
              return (
                <div className="provider-card" key={provider.name}>
                  <h3>
                    {provider.name}{' '}
                    <span className="muted">
                      {viewed?.has_api_key === true
                        ? `API Key：已配置（${viewed.api_key_masked ?? '***'}）`
                        : 'API Key：未配置'}
                    </span>
                  </h3>
                  <div className="form-grid">
                    <label className="field">
                      <span>Base URL</span>
                      <input
                        className="input"
                        aria-label={`${provider.name} Base URL`}
                        value={provider.baseUrl}
                        onChange={(event) => updateProvider(index, { baseUrl: event.target.value })}
                      />
                    </label>
                    <label className="field">
                      <span>API Key（留空保持不变，仅显示掩码）</span>
                      <input
                        className="input"
                        type="password"
                        autoComplete="off"
                        aria-label={`${provider.name} API Key`}
                        placeholder={viewed?.api_key_masked ?? '未配置'}
                        value={provider.apiKey}
                        onChange={(event) => updateProvider(index, { apiKey: event.target.value, clearKey: false })}
                      />
                    </label>
                    <label className="checkbox-label field">
                      <input
                        type="checkbox"
                        checked={provider.clearKey}
                        onChange={(event) => updateProvider(index, { clearKey: event.target.checked })}
                      />
                      清除已保存的 API Key
                    </label>
                    <div className="field">
                      <span>存储方式</span>
                      <button
                        type="button"
                        className="btn small"
                        disabled={busy}
                        onClick={() => void saveProviderEnvKey(provider)}
                      >
                        将输入框中的 Key 保存为环境变量
                      </button>
                    </div>
                  </div>
                  <label className="field">
                    <span>模型清单（JSON 数组，支持 name / thinking / temperature）</span>
                    <textarea
                      className="input mono"
                      rows={6}
                      aria-label={`${provider.name} 模型清单`}
                      value={provider.modelsJson}
                      onChange={(event) => updateProvider(index, { modelsJson: event.target.value })}
                    />
                  </label>
                </div>
              );
            })}
        <div className="provider-card">
          <h3>添加供应商</h3>
          <div className="form-grid">
            <label className="field">
              <span>供应商名称</span>
              <input
                className="input"
                aria-label="新供应商名称"
                placeholder="例如 MyProvider"
                value={newProviderName}
                onChange={(event) => setNewProviderName(event.target.value)}
              />
            </label>
            <label className="field">
              <span>Base URL</span>
              <input
                className="input"
                aria-label="新供应商 Base URL"
                placeholder="https://api.example.com/v1"
                value={newProviderBaseUrl}
                onChange={(event) => setNewProviderBaseUrl(event.target.value)}
              />
            </label>
            <label className="field">
              <span>模型清单（JSON 数组）</span>
              <input
                className="input mono"
                aria-label="新供应商模型清单"
                value={newProviderModels}
                onChange={(event) => setNewProviderModels(event.target.value)}
              />
            </label>
          </div>
          <div className="card-actions">
            <button type="button" className="btn" onClick={() => handleAddProvider()}>
              添加供应商
            </button>
          </div>
        </div>
        <div className="card-actions">
          <button type="button" className="btn primary" disabled={busy} onClick={() => void saveModels()}>
            保存模型配置
          </button>
        </div>
      </section>

      <section className="card">
        <h2>说明</h2>
        <ul className="plain-list">
          <li>settings.json 与 models.json 是用户配置的唯一真源，写入前经严格校验并原子替换 + 备份。</li>
          <li>API Key 只显示掩码；环境变量存储可在首次引导或此处选择，并登记到 env-vars.json（不存值），同时清除 models.json 中的明文 key。</li>
          <li>默认权限模式下，会话可单独切换权限模式并记录 permission.mode_changed 审计事件。</li>
          <li>命令超时优先级：工具 timeout_ms &gt; settings.json command.timeoutMs &gt; CRA2_EXEC_TIMEOUT（秒）&gt; 120000ms。</li>
        </ul>
      </section>
    </div>
  );
}
