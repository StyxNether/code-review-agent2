import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import type {
  ConfigSnapshot,
  ConfigWriteRequest,
  ModelEntry,
  PermissionMode,
  ProviderConfigWrite,
  ProviderPreset,
  Settings,
} from '@cra2/protocol';
import { ApiClientError, api } from '../api';
import {
  expandShorthandDraft,
  formatExactTokens,
  formatTokenCount,
  mergeProviderModels,
  modelDraftFromEntry,
  modelEntryFromDraft,
  parseLevelsInput,
  presetModelDrafts,
  removeModelDraftsByName,
  type ModelDraft,
} from '../model-drafts';
import { diffSettings, isSettingsPatchEmpty } from '../settings-patch';
import {
  settingsDraftsFromSettings,
  settingsFromDrafts,
  type SettingsDrafts,
} from '../settings-drafts';

interface ProviderDraft {
  name: string;
  baseUrl: string;
  models: ModelDraft[];
  apiKey: string;
  clearKey: boolean;
}

/** Pending or applied result of querying the saved provider's `/models`. */
interface ModelRefreshState {
  fetchedCount: number;
  missing: string[];
  applied: boolean;
  added: string[];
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
    models: provider.models.map((entry) => modelDraftFromEntry(entry)),
    apiKey: '',
    clearKey: false,
  }));
}

function nextModelName(existing: readonly ModelDraft[]): string {
  const taken = new Set(existing.map((model) => model.name.trim()));
  if (!taken.has('new-model')) return 'new-model';
  for (let index = 2; index < 1000; index += 1) {
    const candidate = `new-model-${String(index)}`;
    if (!taken.has(candidate)) return candidate;
  }
  return `new-model-${String(Date.now())}`;
}

function collectModelRefs(providers: readonly ProviderDraft[]): string[] {
  const refs: string[] = [];
  for (const provider of providers) {
    for (const model of provider.models) {
      const name = model.name.trim();
      if (name !== '') {
        const ref = `${provider.name}/${name}`;
        if (!refs.includes(ref)) refs.push(ref);
      }
    }
  }
  return refs;
}

function normalizeDefaultModel(providers: readonly ProviderDraft[], current: string): string {
  const refs = collectModelRefs(providers);
  return refs.includes(current) ? current : (refs[0] ?? '');
}

export interface SettingsPageProps {
  onSaved(snapshot: ConfigSnapshot): void;
  presets?: readonly ProviderPreset[];
}

export function SettingsPage({ onSaved, presets = [] }: SettingsPageProps): ReactNode {
  const [snapshot, setSnapshot] = useState<ConfigSnapshot | null>(null);
  const [settings, setSettings] = useState<Settings | null>(null);
  const [initialSettings, setInitialSettings] = useState<Settings | null>(null);
  const [settingsDrafts, setSettingsDrafts] = useState<SettingsDrafts | null>(null);
  const [providers, setProviders] = useState<ProviderDraft[]>([]);
  const [defaultModel, setDefaultModel] = useState('');
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [newProviderName, setNewProviderName] = useState('');
  const [newProviderBaseUrl, setNewProviderBaseUrl] = useState('');
  const [newProviderModel, setNewProviderModel] = useState('new-model');
  const [refreshingProvider, setRefreshingProvider] = useState<string | null>(null);
  const [modelRefresh, setModelRefresh] = useState<Record<string, ModelRefreshState>>({});
  const providersRef = useRef<ProviderDraft[]>(providers);
  providersRef.current = providers;
  const refreshSeqRef = useRef(0);

  function setRefreshState(providerName: string, state: ModelRefreshState | null): void {
    setModelRefresh((prev) => {
      const next = { ...prev };
      if (state === null) {
        delete next[providerName];
      } else {
        next[providerName] = state;
      }
      return next;
    });
  }

  /** Drops pending refresh panels and invalidates any in-flight directory request. */
  function invalidateModelRefresh(): void {
    refreshSeqRef.current += 1;
    setModelRefresh({});
    setRefreshingProvider(null);
  }

  /** Resets both sections (initial load / legacy import). */
  function syncAll(next: ConfigSnapshot): void {
    setSnapshot(next);
    setSettings(next.settings);
    setInitialSettings(next.settings);
    setSettingsDrafts(settingsDraftsFromSettings(next.settings));
    setDefaultModel(next.models?.default ?? '');
    setProviders(draftFromSnapshot(next));
    invalidateModelRefresh();
  }

  /** Refreshes persisted settings without discarding unsaved model drafts. */
  function applySavedSettings(next: ConfigSnapshot): void {
    setSnapshot(next);
    setSettings(next.settings);
    setInitialSettings(next.settings);
    setSettingsDrafts(settingsDraftsFromSettings(next.settings));
  }

  /** Refreshes persisted models without discarding unsaved settings drafts. */
  function applySavedModels(next: ConfigSnapshot): void {
    setSnapshot(next);
    setDefaultModel(next.models?.default ?? '');
    setProviders(draftFromSnapshot(next));
    invalidateModelRefresh();
  }

  useEffect(() => {
    let cancelled = false;
    void (async () => {
      try {
        const next = await api.getConfig();
        if (!cancelled) {
          syncAll(next);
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
    const refs = collectModelRefs(providers);
    if (defaultModel !== '' && !refs.includes(defaultModel)) {
      refs.unshift(defaultModel);
    }
    return refs;
  }, [providers, defaultModel]);

  function handleAddPreset(preset: ProviderPreset): void {
    setError(null);
    setNotice(null);
    const models = presetModelDrafts(preset);
    const existingIndex = providers.findIndex((provider) => provider.name === preset.name);
    if (existingIndex >= 0) {
      if (
        !window.confirm(
          `供应商「${preset.name}」已存在，用预设覆盖其 Base URL 与模型清单？（API Key 保持不变）`,
        )
      ) {
        return;
      }
      invalidateModelRefresh();
      const nextProviders = providers.map((provider, index) =>
        index === existingIndex ? { ...provider, baseUrl: preset.base_url, models } : provider,
      );
      setProviders(nextProviders);
      setDefaultModel((current) => normalizeDefaultModel(nextProviders, current));
      setNotice(`已用预设更新供应商「${preset.name}」的 Base URL 与模型清单`);
      return;
    }
    invalidateModelRefresh();
    const nextProviders: ProviderDraft[] = [
      ...providers,
      {
        name: preset.name,
        baseUrl: preset.base_url,
        models,
        apiKey: '',
        clearKey: false,
      },
    ];
    setProviders(nextProviders);
    setDefaultModel((current) =>
      current === ''
        ? `${preset.name}/${preset.models[0]?.name ?? ''}`
        : normalizeDefaultModel(nextProviders, current),
    );
    setNotice(`已添加预设供应商「${preset.name}」，请填写 API Key 并保存模型配置`);
  }

  function handleAddProvider(): void {
    setError(null);
    setNotice(null);
    const name = newProviderName.trim();
    if (name === '' || name.includes('/')) {
      setError('供应商名称不能为空且不能包含 "/"');
      return;
    }
    if (providers.some((provider) => provider.name === name)) {
      setError(`供应商 ${name} 已存在`);
      return;
    }
    const modelName = newProviderModel.trim();
    if (modelName === '') {
      setError('请填写至少一个模型名称');
      return;
    }
    const nextProviders: ProviderDraft[] = [
      ...providers,
      {
        name,
        baseUrl: newProviderBaseUrl.trim() === '' ? 'https://api.example.com/v1' : newProviderBaseUrl.trim(),
        models: [modelDraftFromEntry(modelName)],
        apiKey: '',
        clearKey: false,
      },
    ];
    setProviders(nextProviders);
    setDefaultModel((current) =>
      current === '' ? `${name}/${modelName}` : normalizeDefaultModel(nextProviders, current),
    );
    setNewProviderName('');
    setNewProviderBaseUrl('');
    setNewProviderModel('new-model');
  }

  async function saveSettings(): Promise<void> {
    if (settings === null || settingsDrafts === null) {
      return;
    }
    setError(null);
    setNotice(null);
    let nextSettings: Settings;
    try {
      nextSettings = settingsFromDrafts(settings, settingsDrafts);
    } catch (err) {
      setError(errorText(err));
      return;
    }
    const patch = diffSettings(initialSettings ?? nextSettings, nextSettings);
    if (isSettingsPatchEmpty(patch)) {
      setNotice('设置未变化');
      return;
    }
    setBusy(true);
    try {
      const request: ConfigWriteRequest = { settings: patch };
      const result = await api.putConfig(request);
      applySavedSettings(result);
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
      setError('至少需要一个模型供应商，请先添加预设供应商或手动添加');
      return;
    }
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const payloadProviders: ProviderConfigWrite[] = providers.map((provider) => {
        if (provider.models.length === 0) {
          throw new Error(`供应商 ${provider.name} 至少需要一个模型`);
        }
        const models: ModelEntry[] = provider.models.map((model) => modelEntryFromDraft(model));
        const names = models.map((model) => (typeof model === 'string' ? model : model.name));
        const duplicates = names.filter((name, index) => names.indexOf(name) !== index);
        if (duplicates.length > 0) {
          throw new Error(`供应商 ${provider.name} 存在重复模型名称：${[...new Set(duplicates)].join('、')}`);
        }
        const apiKeyField = provider.clearKey
          ? { api_key: null }
          : provider.apiKey.trim() !== ''
            ? { api_key: provider.apiKey.trim() }
            : {};
        return {
          name: provider.name,
          base_url: provider.baseUrl.trim(),
          models,
          ...apiKeyField,
        };
      });
      const request: ConfigWriteRequest = {
        models: { default: defaultModel, providers: payloadProviders },
      };
      const result = await api.putConfig(request);
      applySavedModels(result);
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
      // Keep unsaved model/settings drafts; only reflect the new key status.
      setSnapshot(result.config);
      setProviders((prev) =>
        prev.map((item) =>
          item.name === provider.name ? { ...item, apiKey: '', clearKey: false } : item,
        ),
      );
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
        syncAll(next);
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

  function commitProviders(nextProviders: ProviderDraft[]): void {
    setProviders(nextProviders);
    setDefaultModel((current) => normalizeDefaultModel(nextProviders, current));
  }

  function updateModel(providerIndex: number, modelIndex: number, patch: Partial<ModelDraft>): void {
    const provider = providers[providerIndex];
    const presetModel =
      provider === undefined
        ? undefined
        : presets
            .find((item) => item.name === provider.name)
            ?.models.find((item) => item.name === provider.models[modelIndex]?.name.trim());
    // Editing any parameter turns a string-shorthand entry into an explicit
    // object, carrying over the preset hints it inherited while shorthand.
    const editsParameters = Object.keys(patch).some((key) => key !== 'name');
    commitProviders(
      providers.map((item, index) =>
        index === providerIndex
          ? {
              ...item,
              models: item.models.map((model, innerIndex) => {
                if (innerIndex !== modelIndex) {
                  return model;
                }
                if (!editsParameters) {
                  return { ...model, ...patch };
                }
                const base = model.shorthand
                  ? expandShorthandDraft(model, presetModel)
                  : model;
                return { ...base, ...patch, shorthand: false };
              }),
            }
          : item,
      ),
    );
  }

  async function refreshProviderModels(provider: ProviderDraft): Promise<void> {
    setError(null);
    setNotice(null);
    const requestId = refreshSeqRef.current + 1;
    refreshSeqRef.current = requestId;
    setRefreshingProvider(provider.name);
    try {
      const result = await api.providerModels({ provider: provider.name });
      if (requestId !== refreshSeqRef.current) {
        return;
      }
      if (result.models.length === 0) {
        setRefreshState(provider.name, null);
        setNotice(`供应商「${provider.name}」返回的模型列表为空`);
        return;
      }
      const current = providersRef.current.find((item) => item.name === provider.name);
      if (current === undefined) {
        return;
      }
      const merged = mergeProviderModels(current.models, result.models);
      if (merged.added.length === 0) {
        setRefreshState(provider.name, null);
        setNotice(
          `供应商「${provider.name}」返回 ${String(result.models.length)} 个模型，没有缺失模型（不会删除本地模型或覆写参数）`,
        );
        return;
      }
      setRefreshState(provider.name, {
        fetchedCount: result.models.length,
        missing: merged.added,
        applied: false,
        added: [],
      });
      setNotice(
        `供应商「${provider.name}」返回 ${String(result.models.length)} 个模型，发现 ${String(merged.added.length)} 个新模型`,
      );
    } catch (err) {
      if (requestId === refreshSeqRef.current) {
        setError(`刷新供应商「${provider.name}」模型失败：${errorText(err)}`);
      }
    } finally {
      if (requestId === refreshSeqRef.current) {
        setRefreshingProvider(null);
      }
    }
  }

  function applyModelRefresh(providerName: string): void {
    const state = modelRefresh[providerName];
    if (state === undefined || state.applied) {
      return;
    }
    const target = providers.find((item) => item.name === providerName);
    if (target === undefined) {
      return;
    }
    setError(null);
    const merged = mergeProviderModels(target.models, state.missing);
    if (merged.added.length === 0) {
      setRefreshState(providerName, null);
      setNotice('没有可加入的新模型');
      return;
    }
    commitProviders(
      providers.map((item) =>
        item.name === providerName ? { ...item, models: merged.models } : item,
      ),
    );
    setRefreshState(providerName, {
      fetchedCount: state.fetchedCount,
      missing: [],
      applied: true,
      added: merged.added,
    });
    setNotice(
      `已加入 ${String(merged.added.length)} 个新模型到草稿（字符串简写，尚未保存；原有模型与参数保持不变）`,
    );
  }

  function undoModelRefresh(providerName: string): void {
    const state = modelRefresh[providerName];
    if (state === undefined || !state.applied) {
      return;
    }
    const target = providers.find((item) => item.name === providerName);
    if (target === undefined) {
      return;
    }
    setError(null);
    const nextModels = removeModelDraftsByName(target.models, state.added);
    if (nextModels.length === 0) {
      setError(`撤销失败：供应商「${providerName}」至少需要保留一个模型`);
      return;
    }
    commitProviders(
      providers.map((item) =>
        item.name === providerName ? { ...item, models: nextModels } : item,
      ),
    );
    setRefreshState(providerName, null);
    setNotice(`已撤销加入的 ${String(state.added.length)} 个模型`);
  }

  function addModel(providerIndex: number): void {
    invalidateModelRefresh();
    commitProviders(
      providers.map((provider, index) =>
        index === providerIndex
          ? {
              ...provider,
              models: [...provider.models, modelDraftFromEntry(nextModelName(provider.models))],
            }
          : provider,
      ),
    );
  }

  function removeModel(providerIndex: number, modelIndex: number): void {
    const target = providers[providerIndex];
    if (target === undefined || target.models.length <= 1) return;
    invalidateModelRefresh();
    commitProviders(
      providers.map((provider, index) =>
        index === providerIndex
          ? {
              ...provider,
              models: provider.models.filter((_, innerIndex) => innerIndex !== modelIndex),
            }
          : provider,
      ),
    );
  }

  function toggleThinking(
    providerIndex: number,
    modelIndex: number,
    enabled: boolean,
    presetModelThinking?: { selected: string; levels: string[] },
  ): void {
    updateModel(providerIndex, modelIndex, {
      thinking: enabled
        ? presetModelThinking !== undefined
          ? {
              selected: presetModelThinking.selected,
              levelsText: presetModelThinking.levels.join(', '),
            }
          : { selected: 'off', levelsText: 'off, high' }
        : null,
    });
  }

  if (snapshot === null || settings === null || settingsDrafts === null) {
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
        <div>
          <h1>设置</h1>
          <p className="page-subtitle">模型预设、供应商参数与运行默认值；与 CLI 共享同一套校验语义。</p>
        </div>
        <span className="muted data-dir-pill" title={snapshot.data_dir}>
          数据目录：<code>{snapshot.data_dir}</code>
        </span>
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
        <div className="card-head">
          <h2>通用设置</h2>
          <span className="muted small-text">修改后点击“保存设置”，仅写入与初始快照有差异的字段</span>
        </div>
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
              type="text"
              inputMode="decimal"
              aria-label="上下文压缩阈值"
              value={settingsDrafts.threshold}
              onChange={(event) =>
                setSettingsDrafts({ ...settingsDrafts, threshold: event.target.value })
              }
            />
          </label>
          <label className="field">
            <span>命令超时（毫秒）</span>
            <input
              className="input"
              type="text"
              inputMode="numeric"
              aria-label="命令超时"
              value={settingsDrafts.timeoutMs}
              onChange={(event) =>
                setSettingsDrafts({ ...settingsDrafts, timeoutMs: event.target.value })
              }
            />
            <small className="field-hint">优先级：工具 timeout_ms &gt; 此处 &gt; CRA2_EXEC_TIMEOUT（秒）&gt; 120000ms</small>
          </label>
          <label className="field">
            <span>默认轮次 / 上限</span>
            <div className="inline-pair">
              <input
                className="input"
                type="text"
                inputMode="numeric"
                aria-label="默认轮次"
                value={settingsDrafts.roundsDefault}
                onChange={(event) =>
                  setSettingsDrafts({ ...settingsDrafts, roundsDefault: event.target.value })
                }
              />
              <input
                className="input"
                type="text"
                inputMode="numeric"
                aria-label="轮次上限"
                value={settingsDrafts.roundsLimit}
                onChange={(event) =>
                  setSettingsDrafts({ ...settingsDrafts, roundsLimit: event.target.value })
                }
              />
            </div>
          </label>
        </div>
        <label className="checkbox-label field checkbox-field">
          <input
            type="checkbox"
            checked={settings.memory.enabled}
            onChange={(event) =>
              setSettings({ ...settings, memory: { ...settings.memory, enabled: event.target.checked } })
            }
          />
          <span>
            启用长期记忆（SQLite + FTS5）
            <small className="field-hint">关闭后不注入记忆，也不暴露 memory_search / remember 工具</small>
          </span>
        </label>
        <div className="card-actions">
          <button
            type="button"
            className="btn primary"
            data-testid="settings-save"
            disabled={busy}
            onClick={() => void saveSettings()}
          >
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

        {presets.length > 0 && (
          <div className="preset-library">
            <div className="section-subhead">
              <div>
                <h3>预设模型库（{presets.length}）</h3>
                <p className="muted small-text">
                  一键填入供应商 Base URL、经典模型清单与参数（上下文窗口 / 最大输出 / 思考挡位 / 工具与图像能力）；所有字段仍可手动修改。
                </p>
              </div>
            </div>
            <div className="preset-grid" data-testid="preset-library">
              {presets.map((preset) => {
                const inUse = providers.some((provider) => provider.name === preset.name);
                return (
                  <article
                    className={`preset-card ${inUse ? 'in-use' : ''}`}
                    key={preset.id}
                    data-testid={`preset-card-${preset.id}`}
                  >
                    <div className="preset-card-head">
                      <h4>{preset.name}</h4>
                      <span className="badge badge-accent">{preset.models.length} 个模型</span>
                    </div>
                    {preset.description !== undefined && <p className="preset-desc">{preset.description}</p>}
                    <code className="preset-url">{preset.base_url}</code>
                    <div className="preset-models">
                      {preset.models.slice(0, 3).map((model) => (
                        <span className="chip" key={model.name}>
                          {model.name}
                        </span>
                      ))}
                      {preset.models.length > 3 && (
                        <span className="chip chip-muted">+{preset.models.length - 3}</span>
                      )}
                    </div>
                    <div className="preset-card-foot">
                      <div className="preset-links">
                        {preset.api_key_url !== undefined && (
                          <a
                            href={preset.api_key_url}
                            target="_blank"
                            rel="noreferrer"
                            className="small-link"
                          >
                            获取 API Key
                          </a>
                        )}
                        {preset.docs_url !== undefined && (
                          <a
                            href={preset.docs_url}
                            target="_blank"
                            rel="noreferrer"
                            className="small-link"
                          >
                            文档
                          </a>
                        )}
                      </div>
                      <button
                        type="button"
                        className="btn small primary"
                        onClick={() => handleAddPreset(preset)}
                      >
                        {inUse ? '重置为预设' : '使用预设'}
                      </button>
                    </div>
                  </article>
                );
              })}
            </div>
          </div>
        )}

        {snapshot.models === null && providers.length === 0 && (
          <div className="empty-state">
            <strong>尚未配置模型</strong>
            <span className="muted">从上方预设模型库一键添加，或在下方手动添加自定义供应商。</span>
          </div>
        )}

        {providers.length > 0 && (
          <label className="field default-model-field">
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
          const preset = presets.find((item) => item.name === provider.name);
          const refresh = modelRefresh[provider.name];
          const canRefresh = viewed !== undefined;
          return (
            <div className="provider-card" key={provider.name} data-testid={`provider-card-${provider.name}`}>
              <div className="provider-card-head">
                <h3>
                  {provider.name}{' '}
                  <span className={`key-badge ${viewed?.has_api_key === true ? 'ok' : 'warn'}`}>
                    {viewed?.has_api_key === true
                      ? `API Key：已配置（${viewed.api_key_masked ?? '***'}）`
                      : 'API Key：未配置'}
                  </span>
                </h3>
                <div className="provider-card-links">
                  {preset?.api_key_url !== undefined && (
                    <a href={preset.api_key_url} target="_blank" rel="noreferrer" className="small-link">
                      获取 API Key ↗
                    </a>
                  )}
                </div>
              </div>
              {preset?.description !== undefined && (
                <p className="muted small-text provider-desc">{preset.description}</p>
              )}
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
                <label className="checkbox-label field checkbox-field">
                  <input
                    type="checkbox"
                    checked={provider.clearKey}
                    onChange={(event) => updateProvider(index, { clearKey: event.target.checked })}
                  />
                  <span>清除已保存的 API Key</span>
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

              <div className="models-editor">
                <div className="models-editor-head">
                  <div>
                    <span className="field-label">模型清单与参数（{provider.models.length}）</span>
                    <span className="muted small-text">
                      留空表示使用默认策略；上下文窗口用于会话默认上下文预算，最大输出为参考值，均可直接修改
                    </span>
                  </div>
                  <div className="models-editor-actions">
                    <button
                      type="button"
                      className="btn small"
                      data-testid={`refresh-models-${provider.name}`}
                      disabled={busy || !canRefresh || refreshingProvider !== null}
                      title={
                        canRefresh
                          ? '使用已保存的 Base URL 与 API Key 调用供应商 /models，只把缺失模型（字符串简写）合并进草稿，不删除本地模型或覆写参数'
                          : '请先保存模型配置，再使用已保存的 Base URL 与 API Key 查询供应商模型目录'
                      }
                      onClick={() => void refreshProviderModels(provider)}
                    >
                      {refreshingProvider === provider.name ? '查询中…' : '从供应商刷新模型'}
                    </button>
                    <button type="button" className="btn small" onClick={() => addModel(index)}>
                      添加模型
                    </button>
                  </div>
                </div>
                {!canRefresh && (
                  <p className="inline-hint">
                    新供应商尚未保存：先点击“保存模型配置”，再使用已保存的 Base URL 与 API Key 刷新模型目录。
                  </p>
                )}
                {refresh !== undefined && (
                  <div
                    className="provider-refresh-panel"
                    data-testid={`refresh-panel-${provider.name}`}
                  >
                    {refresh.applied ? (
                      <>
                        <span className="small-text">
                          已加入 {refresh.added.length} 个新模型到草稿（字符串简写，尚未保存；原有模型与参数保持不变）
                        </span>
                        <div className="provider-refresh-actions">
                          <button
                            type="button"
                            className="btn small"
                            data-testid={`refresh-undo-${provider.name}`}
                            disabled={busy || refreshingProvider !== null}
                            onClick={() => undoModelRefresh(provider.name)}
                          >
                            撤销
                          </button>
                        </div>
                      </>
                    ) : (
                      <>
                        <span className="small-text">
                          供应商返回 {refresh.fetchedCount} 个模型，其中 {refresh.missing.length}{' '}
                          个尚未加入（仅加入缺失模型，不删除本地模型、不覆写已有参数）：
                        </span>
                        <div className="preset-models">
                          {refresh.missing.slice(0, 20).map((name) => (
                            <span className="chip mono" key={name}>
                              {name}
                            </span>
                          ))}
                          {refresh.missing.length > 20 && (
                            <span className="chip chip-muted">+{refresh.missing.length - 20}</span>
                          )}
                        </div>
                        <div className="provider-refresh-actions">
                          <button
                            type="button"
                            className="btn small primary"
                            data-testid={`refresh-apply-${provider.name}`}
                            disabled={busy || refreshingProvider !== null}
                            onClick={() => applyModelRefresh(provider.name)}
                          >
                            一键加入
                          </button>
                          <button
                            type="button"
                            className="btn small"
                            disabled={busy || refreshingProvider !== null}
                            onClick={() => setRefreshState(provider.name, null)}
                          >
                            关闭
                          </button>
                        </div>
                      </>
                    )}
                  </div>
                )}
                {provider.models.map((model, modelIndex) => {
                  const presetModel = preset?.models.find((item) => item.name === model.name.trim());
                  const levels =
                    model.thinking === null ? [] : parseLevelsInput(model.thinking.levelsText);
                  const selectedOptions = Array.from(
                    new Set([
                      ...(model.thinking !== null ? [model.thinking.selected] : []),
                      'off',
                      ...levels,
                    ]),
                  ).filter((value) => value !== '');
                  const contextValue =
                    model.contextWindow.trim() === '' ? undefined : Number(model.contextWindow);
                  const outputValue =
                    model.maxOutputTokens.trim() === '' ? undefined : Number(model.maxOutputTokens);
                  const contextValid =
                    contextValue !== undefined && Number.isInteger(contextValue) && contextValue > 0;
                  const outputValid =
                    outputValue !== undefined && Number.isInteger(outputValue) && outputValue > 0;
                  return (
                    <div className="model-card" key={modelIndex}>
                      <div className="model-card-head">
                        <label className="field model-name-field">
                          <span>模型名称</span>
                          <input
                            className="input mono"
                            aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} 名称`}
                            value={model.name}
                            onChange={(event) =>
                              updateModel(index, modelIndex, { name: event.target.value })
                            }
                          />
                        </label>
                        {(contextValid || outputValid || model.supportsTools || model.supportsVision) && (
                          <div className="model-meta-chips">
                            {model.shorthand && (
                              <span
                                className="chip chip-muted"
                                title="名称简写：保存为字符串条目并继承同名预设/环境提示，不写入显式参数"
                              >
                                简写
                              </span>
                            )}
                            {contextValid && contextValue !== undefined && (
                              <span
                                className="chip"
                                title={`上下文窗口：${formatExactTokens(contextValue)} tokens`}
                              >
                                上下文 {formatTokenCount(contextValue)}
                              </span>
                            )}
                            {outputValid && outputValue !== undefined && (
                              <span
                                className="chip"
                                title={`最大输出：${formatExactTokens(outputValue)} tokens`}
                              >
                                输出 {formatTokenCount(outputValue)}
                              </span>
                            )}
                            {model.supportsTools && <span className="chip">工具</span>}
                            {model.supportsVision && <span className="chip">图像</span>}
                          </div>
                        )}
                        <button
                          type="button"
                          className="btn small danger"
                          disabled={provider.models.length <= 1}
                          title={provider.models.length <= 1 ? '每个供应商至少保留一个模型' : '移除模型'}
                          onClick={() => removeModel(index, modelIndex)}
                        >
                          移除
                        </button>
                      </div>
                      <div className="model-params-grid">
                        <label className="field">
                          <span>temperature（0–2，留空按默认策略）</span>
                          <input
                            className="input"
                            type="number"
                            min="0"
                            max="2"
                            step="0.05"
                            aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} temperature`}
                            placeholder="默认策略"
                            value={model.temperature}
                            onChange={(event) =>
                              updateModel(index, modelIndex, { temperature: event.target.value })
                            }
                          />
                        </label>
                        <label className="field">
                          <span>上下文窗口（tokens）</span>
                          <input
                            className="input"
                            type="number"
                            min="1"
                            aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} 上下文窗口`}
                            placeholder="如 1048576"
                            value={model.contextWindow}
                            onChange={(event) =>
                              updateModel(index, modelIndex, { contextWindow: event.target.value })
                            }
                          />
                        </label>
                        <label className="field">
                          <span>最大输出（tokens）</span>
                          <input
                            className="input"
                            type="number"
                            min="1"
                            aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} 最大输出`}
                            placeholder="如 128000"
                            value={model.maxOutputTokens}
                            onChange={(event) =>
                              updateModel(index, modelIndex, { maxOutputTokens: event.target.value })
                            }
                          />
                        </label>
                        <div className="field">
                          <span>能力标记</span>
                          <div className="capability-row">
                            <label className="checkbox-label">
                              <input
                                type="checkbox"
                                checked={model.supportsTools}
                                onChange={(event) =>
                                  updateModel(index, modelIndex, { supportsTools: event.target.checked })
                                }
                              />
                              工具调用
                            </label>
                            <label className="checkbox-label">
                              <input
                                type="checkbox"
                                checked={model.supportsVision}
                                onChange={(event) =>
                                  updateModel(index, modelIndex, { supportsVision: event.target.checked })
                                }
                              />
                              图像输入
                            </label>
                          </div>
                        </div>
                      </div>
                      <div className="thinking-editor">
                        <label className="checkbox-label">
                          <input
                            type="checkbox"
                            checked={model.thinking !== null}
                            onChange={(event) =>
                              toggleThinking(index, modelIndex, event.target.checked, presetModel?.thinking)
                            }
                          />
                          <span>配置思考挡位（thinking）</span>
                        </label>
                        {model.thinking !== null && (
                          <div className="thinking-fields">
                            <label className="field">
                              <span>当前挡位 selected</span>
                              <select
                                className="input"
                                aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} 思考挡位`}
                                value={model.thinking.selected}
                                onChange={(event) =>
                                  updateModel(index, modelIndex, {
                                    thinking: {
                                      selected: event.target.value,
                                      levelsText: model.thinking?.levelsText ?? '',
                                    },
                                  })
                                }
                              >
                                {selectedOptions.map((level) => (
                                  <option key={level} value={level}>
                                    {level}
                                  </option>
                                ))}
                              </select>
                            </label>
                            <label className="field">
                              <span>可选挡位 levels（逗号分隔）</span>
                              <input
                                className="input mono"
                                aria-label={`${provider.name} 模型 ${String(modelIndex + 1)} 思考挡位列表`}
                                value={model.thinking?.levelsText ?? ''}
                                onChange={(event) =>
                                  updateModel(index, modelIndex, {
                                    thinking: {
                                      selected: model.thinking?.selected ?? 'off',
                                      levelsText: event.target.value,
                                    },
                                  })
                                }
                              />
                            </label>
                          </div>
                        )}
                        {presetModel?.thinking_note !== undefined && (
                          <p className="inline-hint">{presetModel.thinking_note}</p>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          );
        })}

        <div className="provider-card provider-card-custom">
          <h3>手动添加供应商</h3>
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
              <span>首个模型名称</span>
              <input
                className="input mono"
                aria-label="新供应商模型名称"
                placeholder="new-model"
                value={newProviderModel}
                onChange={(event) => setNewProviderModel(event.target.value)}
              />
            </label>
          </div>
          <div className="card-actions">
            <button type="button" className="btn" onClick={() => handleAddProvider()}>
              添加供应商
            </button>
          </div>
        </div>

        <div className="card-actions card-actions-sticky">
          <span className="muted small-text">保存将校验全部模型参数并原子写入 models.json（保留 .bak 备份）</span>
          <button type="button" className="btn primary" disabled={busy} onClick={() => void saveModels()}>
            保存模型配置
          </button>
        </div>
      </section>

      <section className="card">
        <h2>说明</h2>
        <ul className="plain-list">
          <li>settings.json 与 models.json 是用户配置的唯一真源，写入前经严格校验并原子替换 + 备份。</li>
          <li>模型条目支持 name / thinking / temperature / context_window / max_output_tokens / supports_tools / supports_vision 字段；预设值为可编辑参考值，以供应商实际能力为准。</li>
          <li>context_window 作为会话默认上下文预算（按会话当前模型动态生效；显式设置 CRA2_MAX_CONTEXT_TOKENS 时取两者较小值，未配置上下文窗口时回退 env 或 100000）。</li>
          <li>API Key 只显示掩码；环境变量存储可在首次引导或此处选择，并登记到 env-vars.json（不存值），同时清除 models.json 中的明文 key。</li>
          <li>默认权限模式下，会话可单独切换权限模式并记录 permission.mode_changed 审计事件。</li>
          <li>命令超时优先级：工具 timeout_ms &gt; settings.json command.timeoutMs &gt; CRA2_EXEC_TIMEOUT（秒）&gt; 120000ms。</li>
        </ul>
      </section>
    </div>
  );
}
