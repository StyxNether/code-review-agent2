import { realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import { z } from 'zod';
import {
  AuthSessionRequestSchema,
  ConfigTestRequestSchema,
  ConfigWriteRequestSchema,
  EnvKeyWriteRequestSchema,
  OnboardingRequestSchema,
  ProviderModelsRequestSchema,
  WorkspaceCreateRequestSchema,
  type BootstrapResponse,
  type ConfigSnapshot,
  type FileContentResponse,
  type FileTreeResponse,
  type ProviderModelsResponse,
  type UsageResponse,
} from '@cra2/protocol';
import {
  ENV_FALLBACK_PROVIDER_NAME,
  LLMError,
  createWorkspace,
  listDir,
  readFile,
} from '@cra2/core';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import {
  parseWith,
  readJsonBody,
  requireParam,
  requireWorkspaceRecord,
  setSessionCookie,
} from '../http.js';
import { toSessionDto, toWorkspaceDto } from '../views.js';

export const ImportLegacyRequestSchema = z.strictObject({ overwrite: z.boolean().optional() });

function createWorkspaceFor(ctx: ServerContext, workspaceId: string) {
  const record = requireWorkspaceRecord(ctx, workspaceId);
  try {
    return {
      record,
      workspace: createWorkspace({
        root: record.pathReal || record.path,
        dataDir: ctx.dataDir,
        appHome: ctx.appHome,
      }),
    };
  } catch (error) {
    throw new ApiError(
      409,
      'workspace_unavailable',
      `工作区不可用：${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

function mapFileToolError(content: string): ApiError {
  const message = content.replace(/^错误：/, '');
  if (message.includes('不存在')) {
    return new ApiError(404, 'path_not_found', message);
  }
  if (message.includes('超出工作区') || message.includes('禁止')) {
    return new ApiError(403, 'path_denied', message);
  }
  if (message.includes('不是目录') || message.includes('不是文件')) {
    return new ApiError(422, 'invalid_path', message);
  }
  return new ApiError(422, 'file_error', message);
}

/** Upstream provider-directory failures keep the LLM layer's masked message. */
function mapProviderModelsError(error: LLMError): ApiError {
  switch (error.code) {
    case 'config':
      return new ApiError(422, 'provider_config_error', error.message);
    case 'timeout':
      return new ApiError(502, 'provider_timeout', error.message);
    case 'auth':
      return new ApiError(502, 'provider_auth', error.message);
    case 'network':
      return new ApiError(502, 'provider_network', error.message);
    default:
      return new ApiError(502, 'provider_error', error.message);
  }
}

/** Health, auth, bootstrap, config, onboarding, workspaces, files and usage. */
export function registerSystemRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/health', (c: Context) => {
    return c.json({ ok: true, name: 'code-review-agent2', version: '1.0.0' });
  });

  app.post('/api/auth/session', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(AuthSessionRequestSchema, raw, '认证请求格式不正确');
    if (body.token !== ctx.token) {
      throw new ApiError(401, 'invalid_token', 'token 无效或已过期');
    }
    setSessionCookie(c, ctx.token);
    return c.json({ authenticated: true });
  });

  app.get('/api/bootstrap', (c: Context) => {
    const snapshot = ctx.config.getSnapshot();
    const settings = snapshot.settings;
    const workspaces = ctx.storage.workspaces.list().map(toWorkspaceDto);
    const sessions = ctx.sessionService.listSessions({}).map(toSessionDto);
    const response: BootstrapResponse = {
      needsOnboarding: snapshot.needs_onboarding,
      config: snapshot,
      presets: ctx.config.presets.map((preset) => preset),
      workspaces,
      sessions,
      defaultPermissionMode: settings.permissionMode,
      memoryEnabled: settings.memory.enabled,
      environment: {
        platform: process.platform,
        os: `${process.platform} ${process.arch}`,
        node: process.version,
        ...(ctx.env.SHELL !== undefined ? { shell: ctx.env.SHELL } : {}),
        cwd: ctx.defaultCwd,
      },
    };
    return c.json(response);
  });

  app.get('/api/config', (c: Context) => {
    const snapshot: ConfigSnapshot = ctx.config.getSnapshot();
    return c.json(snapshot);
  });

  app.put('/api/config', async (c: Context) => {
    const raw = await readJsonBody(c);
    // Validate with the shared write schema first so empty API keys etc. fail
    // with 422 before touching disk; pass the raw payload to preserve partial
    // settings patch semantics.
    parseWith(ConfigWriteRequestSchema, raw, '配置写入校验失败');
    const snapshot = ctx.config.writeConfig(raw);
    return c.json(snapshot);
  });

  app.post('/api/config/test', async (c: Context) => {
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(ConfigTestRequestSchema, raw, '连通性测试参数不正确');
    const resolved = ctx.config.resolveModel({
      ...(body.modelRef !== undefined ? { modelRef: body.modelRef } : {}),
      ...(body.provider !== undefined ? { provider: body.provider } : {}),
      ...(body.model !== undefined ? { model: body.model } : {}),
      ...(body.thinking !== undefined ? { thinking: body.thinking } : {}),
    });
    if (resolved === null) {
      throw new ApiError(422, 'model_not_configured', '无法解析模型：请先完成模型配置并设置 API key');
    }
    const result = await (ctx.options.probe !== undefined ? ctx.options.probe(resolved) : ctx.core.llm.probe(resolved));
    return c.json(result);
  });

  app.post('/api/config/provider-models', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(ProviderModelsRequestSchema, raw, '模型目录请求参数不正确');
    // Resolve the saved provider connection (base_url + inline/env key) only;
    // no client-supplied URLs or keys are accepted by this endpoint.
    const modelRef = body.modelRef;
    const providerName =
      modelRef !== undefined ? modelRef.slice(0, modelRef.indexOf('/')) : body.provider;
    if (providerName === undefined) {
      throw new ApiError(422, 'validation_error', '至少提供 provider 或 modelRef 之一');
    }
    // `Environment/<model>` refs come from the env-fallback path (no models.json);
    // resolve them by model name so the modelRef contract works there too.
    const resolved =
      modelRef !== undefined && providerName === ENV_FALLBACK_PROVIDER_NAME
        ? ctx.config.resolveModel({ model: modelRef.slice(modelRef.indexOf('/') + 1) })
        : ctx.config.resolveModel({ provider: providerName });
    if (resolved === null) {
      // resolveModel only returns null in the env-fallback path when no key is set.
      throw new ApiError(
        422,
        'missing_key',
        `供应商「${providerName}」未配置 API key：请在供应商配置中补充，或设置对应环境变量。`,
      );
    }
    try {
      const models = await ctx.core.llm.listProviderModels(resolved, {
        signal: c.req.raw.signal,
      });
      const response: ProviderModelsResponse = {
        provider: resolved.provider ?? providerName,
        models,
      };
      return c.json(response);
    } catch (error) {
      if (error instanceof LLMError) {
        throw mapProviderModelsError(error);
      }
      throw error;
    }
  });

  app.post('/api/onboarding', async (c: Context) => {
    const raw = await readJsonBody(c);
    parseWith(OnboardingRequestSchema, raw, '引导配置校验失败');
    const result = await ctx.config.completeOnboarding(raw);
    return c.json({
      config: result.config,
      ...(result.envVar !== undefined ? { envVar: result.envVar } : {}),
      ...(result.envPersisted !== undefined ? { envPersisted: result.envPersisted } : {}),
    });
  });

  app.post('/api/config/env-key', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(EnvKeyWriteRequestSchema, raw, '环境变量 Key 写入参数不正确');
    const loaded = ctx.config.readModels();
    if (loaded.exists && !loaded.valid) {
      throw new ApiError(422, 'invalid_models', `models.json 无法解析：${loaded.errors.join('; ')}`);
    }
    const models = loaded.models;
    const provider = models?.providers.find((item) => item.name === body.provider);
    if (models !== null && provider === undefined) {
      throw new ApiError(404, 'unknown_provider', `供应商不存在：${body.provider}`);
    }
    const stored = await ctx.config.setEnvApiKey(body.provider, body.api_key);
    if (models !== null && provider !== undefined && (provider.api_key ?? '').trim() !== '') {
      // Environment storage wins only after the plaintext key is cleared; other
      // providers keep their existing keys (api_key omitted = unchanged).
      ctx.config.writeModelsWithKeySemantics({
        default: models.default,
        providers: models.providers.map((item) => ({
          name: item.name,
          base_url: item.base_url,
          models: item.models,
          ...(item.name === body.provider ? { api_key: null } : {}),
        })),
      });
    }
    return c.json({ envVar: stored.envVar, setAt: stored.setAt, config: ctx.config.getSnapshot() });
  });

  app.post('/api/config/import-legacy', async (c: Context) => {
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(ImportLegacyRequestSchema, raw, '导入参数不正确');
    const result = ctx.config.importLegacy({
      ...(body.overwrite !== undefined ? { overwrite: body.overwrite } : {}),
    });
    const reason =
      result.status === 'exists'
        ? '目标 models.json 已存在，未覆盖（如需覆盖请显式传 overwrite:true）'
        : result.status === 'not_found'
          ? `未找到旧配置：${result.sourcePath}`
          : result.status === 'invalid'
            ? (result.error ?? '旧配置无法解析')
            : undefined;
    return c.json({
      imported: result.status === 'imported',
      ...(reason !== undefined ? { reason } : {}),
      providers: result.models?.providers.length ?? 0,
      ...(result.models !== undefined ? { defaultModel: result.models.default } : {}),
    });
  });

  app.get('/api/workspaces', (c: Context) => {
    return c.json({ workspaces: ctx.storage.workspaces.list().map(toWorkspaceDto) });
  });

  app.post('/api/workspaces', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(WorkspaceCreateRequestSchema, raw, '工作区参数不正确');
    const absolute = path.resolve(body.path);
    let real: string;
    try {
      const stat = statSync(absolute);
      if (!stat.isDirectory()) {
        throw new ApiError(422, 'workspace_not_directory', `路径不是目录：${body.path}`);
      }
      real = realpathSync(absolute);
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      throw new ApiError(422, 'workspace_not_found', `目录不存在或不可访问：${body.path}`);
    }
    const normalize = (value: string): string =>
      process.platform === 'win32' ? value.toLowerCase() : value;
    const dataDirReal = (() => {
      try {
        return realpathSync(ctx.dataDir);
      } catch {
        return ctx.dataDir;
      }
    })();
    const realNorm = normalize(real);
    const dataNorm = normalize(dataDirReal);
    if (realNorm === dataNorm || realNorm.startsWith(`${dataNorm}${path.sep}`)) {
      throw new ApiError(422, 'workspace_invalid', '工作区不能位于数据目录内');
    }
    const workspace = createWorkspace({ root: real, dataDir: ctx.dataDir, appHome: ctx.appHome });
    const record = ctx.storage.workspaces.create({
      path: real,
      pathReal: workspace.rootReal,
      ...(body.name !== undefined ? { name: body.name } : {}),
    });
    return c.json({ workspace: toWorkspaceDto(record) }, 201);
  });

  app.get('/api/workspaces/:id/files/tree', (c: Context) => {
    const workspaceId = requireParam(c, 'id');
    const { workspace } = createWorkspaceFor(ctx, workspaceId);
    const pathQuery = c.req.query('path');
    const rawPath = pathQuery !== undefined && pathQuery.trim() !== '' ? pathQuery.trim() : '.';
    const depthRaw = c.req.query('depth');
    let depth = 2;
    if (depthRaw !== undefined && depthRaw !== '') {
      if (!/^\d+$/.test(depthRaw)) {
        throw new ApiError(422, 'invalid_query', 'depth 必须是 1–3 的整数');
      }
      depth = Number.parseInt(depthRaw, 10);
      if (depth < 1 || depth > 3) {
        throw new ApiError(422, 'invalid_query', 'depth 必须是 1–3 的整数');
      }
    }
    const result = listDir(workspace, { path: rawPath, depth, respect_gitignore: true });
    if (!result.ok) {
      throw mapFileToolError(result.content);
    }
    const response: FileTreeResponse = {
      workspaceId,
      path: rawPath,
      depth,
      tree: result.content,
      truncated: result.truncated === true,
    };
    return c.json(response);
  });

  app.get('/api/files/content', (c: Context) => {
    const workspaceId = c.req.query('workspaceId');
    const rawPath = c.req.query('path');
    if (workspaceId === undefined || workspaceId === '' || rawPath === undefined || rawPath === '') {
      throw new ApiError(422, 'invalid_query', '缺少 workspaceId 或 path 查询参数');
    }
    const { workspace } = createWorkspaceFor(ctx, workspaceId);
    const resolved = workspace.resolve(rawPath);
    if (!resolved.insideWorkspace || resolved.denied) {
      throw new ApiError(403, 'path_denied', '路径不允许访问');
    }
    if (resolved.credential) {
      throw new ApiError(
        403,
        'credential_path',
        '凭证类路径不能在文件面板直接读取，请在会话中经审批访问。',
      );
    }
    if (!resolved.exists) {
      throw new ApiError(404, 'file_not_found', `文件不存在：${rawPath}`);
    }
    if (resolved.isDirectory) {
      throw new ApiError(422, 'path_is_directory', `路径是目录：${rawPath}`);
    }
    const parseOptionalPositive = (value: string | undefined, name: string): number | undefined => {
      if (value === undefined || value === '') {
        return undefined;
      }
      if (!/^\d+$/.test(value) || Number.parseInt(value, 10) < 1) {
        throw new ApiError(422, 'invalid_query', `${name} 必须是正整数`);
      }
      return Number.parseInt(value, 10);
    };
    const offset = parseOptionalPositive(c.req.query('offset'), 'offset');
    const limit = parseOptionalPositive(c.req.query('limit'), 'limit');
    const result = readFile(workspace, {
      path: rawPath,
      ...(offset !== undefined ? { offset } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    if (!result.ok) {
      throw mapFileToolError(result.content);
    }
    const readInfo = result.metadata?.readInfo as
      | {
          totalLines?: number;
          startLine?: number;
          endLine?: number;
          nextOffset?: number;
          encoding?: string;
        }
      | undefined;
    const response: FileContentResponse = {
      workspaceId,
      path: resolved.relativePath || rawPath,
      content: result.content,
      truncated: result.truncated === true,
      ...(readInfo?.encoding !== undefined ? { encoding: readInfo.encoding } : {}),
      ...(readInfo?.totalLines !== undefined ? { totalLines: readInfo.totalLines } : {}),
      ...(readInfo?.startLine !== undefined ? { startLine: readInfo.startLine } : {}),
      ...(readInfo?.endLine !== undefined ? { endLine: readInfo.endLine } : {}),
      ...(readInfo?.nextOffset !== undefined ? { nextOffset: readInfo.nextOffset } : {}),
    };
    return c.json(response);
  });

  app.get('/api/usage', (c: Context) => {
    const sessionId = c.req.query('sessionId');
    const allSessions = ctx.sessionService.listSessions({ includeArchived: true });
    const sessionSummaries = allSessions
      .map((session) => ({
        sessionId: session.id,
        title: session.title,
        summary: ctx.storage.sessions.summarizeUsage({ sessionId: session.id }),
      }))
      .filter((entry) => entry.summary.calls > 0);
    if (sessionId !== undefined && sessionId !== '') {
      const session = ctx.storage.sessions.getSession(sessionId);
      if (session === undefined) {
        throw new ApiError(404, 'session_not_found', `会话不存在：${sessionId}`);
      }
      const response: UsageResponse = {
        summary: ctx.storage.sessions.summarizeUsage({ sessionId }),
        sessions: sessionSummaries,
        sessionId,
        calls: ctx.storage.sessions.listCallUsage(sessionId),
      };
      return c.json(response);
    }
    const response: UsageResponse = {
      summary: ctx.storage.sessions.summarizeUsage({}),
      sessions: sessionSummaries,
    };
    return c.json(response);
  });
}
