import { existsSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import type { Context, Hono } from 'hono';
import {
  MemoryCreateRequestSchema,
  MemoryKindSchema,
  MemoryPatchRequestSchema,
  MemoryScopeSchema,
  MemoryStatusSchema,
  ReviewCreateRequestSchema,
  ReviewKindSchema,
  type MemorySearchResponse,
} from '@cra2/protocol';
import { ConfigError, renderReviewJson, renderReviewMarkdown } from '@cra2/core';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import { parseWith, readJsonBody, requireParam, requireWorkspaceRecord } from '../http.js';

function pathKey(value: string): string {
  const resolved = path.resolve(value);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isInsideRoot(root: string, candidate: string): boolean {
  const relative = path.relative(pathKey(root), pathKey(candidate));
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function safeRealpath(target: string): string {
  try {
    return realpathSync(target);
  } catch {
    return path.resolve(target);
  }
}

/** Validates that every review path resolves inside the authorized workspace root. */
function validateReviewPaths(cwd: string, root: string, paths: readonly string[] | undefined): void {
  if (paths === undefined) {
    return;
  }
  const rootReal = safeRealpath(root);
  for (const input of paths) {
    if (input.includes('\0')) {
      throw new ApiError(422, 'invalid_path', '审查路径包含非法字符');
    }
    const candidate = path.resolve(cwd, input);
    if (!isInsideRoot(root, candidate)) {
      throw new ApiError(422, 'path_outside_workspace', `审查路径超出工作区范围：${input}`);
    }
    if (existsSync(candidate) && !isInsideRoot(rootReal, safeRealpath(candidate))) {
      throw new ApiError(
        422,
        'path_outside_workspace',
        `审查路径（经符号链接解析）超出工作区范围：${input}`,
      );
    }
  }
}

function validateReviewModel(ctx: ServerContext, modelRef: string | undefined): void {
  if (ctx.options.llm !== undefined && ctx.config.getSnapshot().models === null) {
    return;
  }
  try {
    const resolved =
      modelRef !== undefined
        ? ctx.config.resolveModel({ modelRef })
        : ctx.config.resolveModel();
    if (resolved === null) {
      throw new ApiError(422, 'model_unavailable', '模型不可用：请检查 models.json 与 API key 配置');
    }
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }
    if (error instanceof ConfigError) {
      throw new ApiError(422, 'model_unavailable', `模型不可用：${error.message}`);
    }
    throw error;
  }
}

/** Review runner endpoints and memory management endpoints. */
export function registerReviewAndMemoryRoutes(app: Hono, ctx: ServerContext): void {
  /** On-demand TTL sweep so reads never report stale `active` entries. */
  const expireDue = async (): Promise<void> => {
    try {
      const result = await ctx.memory.expireDue();
      if (result.mirrorStale) {
        ctx.logger.error('记忆 TTL 到期后 Markdown 镜像再生失败（已标记为陈旧）');
      }
    } catch (error) {
      ctx.logger.error('记忆 TTL 到期扫描失败', error);
    }
  };
  app.post('/api/reviews', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(ReviewCreateRequestSchema, raw, '审查参数不正确');
    let cwd: string;
    let root: string;
    if (body.workspaceId !== undefined) {
      const record = requireWorkspaceRecord(ctx, body.workspaceId);
      const target = record.pathReal || record.path;
      if (!existsSync(target) || !statSync(target).isDirectory()) {
        throw new ApiError(409, 'workspace_unavailable', `工作区目录不存在：${target}`);
      }
      cwd = target;
      root = target;
    } else if (body.cwd !== undefined) {
      if (!path.isAbsolute(body.cwd)) {
        throw new ApiError(422, 'invalid_cwd', 'cwd 必须是绝对路径');
      }
      if (!existsSync(body.cwd) || !statSync(body.cwd).isDirectory()) {
        throw new ApiError(422, 'cwd_not_found', `cwd 不存在：${body.cwd}`);
      }
      const realCwd = safeRealpath(body.cwd);
      const authorized = ctx.workspaces
        .list()
        .some((record) => pathKey(safeRealpath(record.pathReal || record.path)) === pathKey(realCwd));
      if (!authorized) {
        throw new ApiError(
          403,
          'cwd_not_authorized',
          'cwd 必须是已注册的工作区目录；请先通过 /api/workspaces 添加该工作区',
        );
      }
      cwd = realCwd;
      root = realCwd;
    } else {
      throw new ApiError(422, 'cwd_required', '请提供 workspaceId 或 cwd');
    }
    validateReviewPaths(cwd, root, body.paths);
    validateReviewModel(ctx, body.modelRef);
    const result = await ctx.reviewRunner.run({
      cwd,
      ...(body.paths !== undefined ? { paths: body.paths } : {}),
      ...(body.stdin !== undefined ? { stdin: body.stdin } : {}),
      ...(body.permissionMode !== undefined ? { permissionMode: body.permissionMode } : {}),
      ...(body.perFile !== undefined ? { perFile: body.perFile } : {}),
      ...(body.allowExec !== undefined ? { allowExec: body.allowExec } : {}),
      ...(body.format !== undefined ? { format: body.format } : {}),
      ...(body.modelRef !== undefined ? { modelRef: body.modelRef } : {}),
      ...(body.maxRounds !== undefined ? { maxRounds: body.maxRounds } : {}),
    });
    const review =
      ctx.readModel.getReview(result.reviewId) ?? ctx.readModel.getReviewByRunId(result.runId);
    if (review === undefined) {
      throw new ApiError(500, 'review_record_missing', '审查结果记录缺失');
    }
    return c.json({
      review,
      exitCode: result.exitCode,
      usage: result.usage,
      markdown: result.markdown,
      json: result.json,
    });
  });

  app.get('/api/reviews', (c: Context) => {
    const sessionId = c.req.query('sessionId');
    const kindRaw = c.req.query('kind');
    let kind: ReturnType<typeof ReviewKindSchema.parse> | undefined;
    if (kindRaw !== undefined && kindRaw !== '') {
      const parsed = ReviewKindSchema.safeParse(kindRaw);
      if (!parsed.success) {
        throw new ApiError(422, 'invalid_query', 'kind 必须是 inline|stdin|project|per-file');
      }
      kind = parsed.data;
    }
    const reviews = ctx.readModel.listReviews({
      ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
      ...(kind !== undefined ? { kind } : {}),
    });
    return c.json({ reviews });
  });

  app.get('/api/reviews/:runId', (c: Context) => {
    const runId = requireParam(c, 'runId');
    const review = ctx.readModel.getReviewByRunId(runId);
    if (review === undefined) {
      throw new ApiError(404, 'review_not_found', `审查记录不存在：${runId}`);
    }
    return c.json({ review });
  });

  app.get('/api/reviews/:runId/report', (c: Context) => {
    const runId = requireParam(c, 'runId');
    const review = ctx.readModel.getReviewByRunId(runId);
    if (review === undefined) {
      throw new ApiError(404, 'review_not_found', `审查记录不存在：${runId}`);
    }
    const format = (c.req.query('format') ?? 'md').toLowerCase();
    if (format !== 'md' && format !== 'json') {
      throw new ApiError(422, 'invalid_query', 'format 仅支持 md 或 json');
    }
    if (format === 'json') {
      return new Response(renderReviewJson(review.result), {
        status: 200,
        headers: {
          'Content-Type': 'application/json; charset=utf-8',
          'Content-Disposition': `inline; filename="review-${runId}.json"`,
        },
      });
    }
    return new Response(renderReviewMarkdown(review.result), {
      status: 200,
      headers: {
        'Content-Type': 'text/markdown; charset=utf-8',
        'Content-Disposition': `inline; filename="review-${runId}.md"`,
      },
    });
  });

  app.get('/api/memory', async (c: Context) => {
    await expireDue();
    const scopeRaw = c.req.query('scope');
    let scope: ReturnType<typeof MemoryScopeSchema.parse> | 'all' = 'all';
    if (scopeRaw !== undefined && scopeRaw !== '') {
      if (scopeRaw === 'all') {
        scope = 'all';
      } else {
        const parsed = MemoryScopeSchema.safeParse(scopeRaw);
        if (!parsed.success) {
          throw new ApiError(422, 'invalid_query', 'scope 必须是 project|user|all');
        }
        scope = parsed.data;
      }
    }
    const projectId = c.req.query('projectId');
    const kindRaw = c.req.query('kind');
    let kindFilter: ReturnType<typeof MemoryKindSchema.parse> | undefined;
    if (kindRaw !== undefined && kindRaw !== '') {
      const parsed = MemoryKindSchema.safeParse(kindRaw);
      if (!parsed.success) {
        throw new ApiError(422, 'invalid_query', 'kind 必须是 semantic|episodic|procedural');
      }
      kindFilter = parsed.data;
    }
    const statusRaw = c.req.query('status');
    let statuses: Array<ReturnType<typeof MemoryStatusSchema.parse>> | undefined;
    if (statusRaw !== undefined && statusRaw !== '') {
      statuses = statusRaw.split(',').map((part) => {
        const parsed = MemoryStatusSchema.safeParse(part.trim());
        if (!parsed.success) {
          throw new ApiError(422, 'invalid_query', 'status 必须是 active|superseded|expired|archived');
        }
        return parsed.data;
      });
    }
    const quarantinedRaw = c.req.query('includeQuarantined');
    const includeQuarantined = quarantinedRaw !== 'false' && quarantinedRaw !== '0';
    const deletedRaw = c.req.query('includeDeleted');
    const includeDeleted = deletedRaw === 'true' || deletedRaw === '1';
    let memories = ctx.memory.listMemories({
      scope,
      ...(projectId !== undefined && projectId !== '' ? { projectId } : {}),
      ...(statuses !== undefined ? { statuses } : {}),
      includeQuarantined,
      includeDeleted,
    });
    if (kindFilter !== undefined) {
      memories = memories.filter((entry) => entry.kind === kindFilter);
    }
    return c.json({ memories });
  });

  app.post('/api/memory', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(MemoryCreateRequestSchema, raw, '记忆参数不正确');
    const candidate = {
      kind: body.kind,
      scope: body.scope,
      content: body.content,
      evidence: body.evidence,
      ...(body.key !== undefined ? { key: body.key } : {}),
      ...(body.importance !== undefined ? { importance: body.importance } : {}),
      ...(body.ttl !== undefined ? { ttl: body.ttl } : {}),
    };
    const result = await ctx.memory.remember(candidate, {
      origin: 'user',
      source: 'user',
      actor: 'user',
      autoCommit: true,
      ...(body.projectId !== undefined ? { projectId: body.projectId } : {}),
    });
    return c.json(
      {
        memory: result.entry,
        action: result.action,
        mirrorStale: result.mirrorStale,
      },
      201,
    );
  });

  app.get('/api/memory/search', (c: Context) => {
    const query = c.req.query('q');
    if (query === undefined || query.trim() === '') {
      throw new ApiError(422, 'invalid_query', '缺少查询参数 q');
    }
    const scopeRaw = c.req.query('scope');
    let scope: ReturnType<typeof MemoryScopeSchema.parse> | 'all' | undefined;
    if (scopeRaw !== undefined && scopeRaw !== '') {
      if (scopeRaw === 'all') {
        scope = 'all';
      } else {
        const parsed = MemoryScopeSchema.safeParse(scopeRaw);
        if (!parsed.success) {
          throw new ApiError(422, 'invalid_query', 'scope 必须是 project|user|all');
        }
        scope = parsed.data;
      }
    }
    const projectId = c.req.query('projectId');
    const limitRaw = c.req.query('limit');
    let limit: number | undefined;
    if (limitRaw !== undefined && limitRaw !== '') {
      if (!/^\d+$/.test(limitRaw) || Number.parseInt(limitRaw, 10) < 1) {
        throw new ApiError(422, 'invalid_query', 'limit 必须是正整数');
      }
      limit = Math.min(8, Number.parseInt(limitRaw, 10));
    }
    const result = ctx.memory.searchMemories(query, {
      ...(scope !== undefined ? { scope } : {}),
      ...(projectId !== undefined && projectId !== '' ? { projectId } : {}),
      ...(limit !== undefined ? { limit } : {}),
    });
    const response: MemorySearchResponse = {
      entries: result.entries,
      injections: result.injections,
      mode: result.mode,
      truncated: result.truncated,
      omitted: result.omitted,
      tokensUsed: result.tokensUsed,
      content: result.content,
    };
    return c.json(response);
  });

  app.get('/api/memory/:id', async (c: Context) => {
    await expireDue();
    const id = requireParam(c, 'id');
    const memory = ctx.memory.getMemory(id);
    if (memory === undefined) {
      throw new ApiError(404, 'memory_not_found', `记忆不存在：${id}`);
    }
    const events = ctx.memory.listEvents({ memoryId: id });
    return c.json({ memory, events });
  });

  app.patch('/api/memory/:id', async (c: Context) => {
    const id = requireParam(c, 'id');
    const raw = await readJsonBody(c);
    const body = parseWith(MemoryPatchRequestSchema, raw, '记忆更新参数不正确');
    const patch = {
      ...(body.content !== undefined ? { content: body.content } : {}),
      ...(body.importance !== undefined ? { importance: body.importance } : {}),
      ...(body.quarantined !== undefined ? { quarantined: body.quarantined } : {}),
      ...(body.status !== undefined ? { status: body.status } : {}),
      ...(body.key !== undefined ? { key: body.key } : {}),
      ...(body.validUntil !== undefined ? { validUntil: body.validUntil } : {}),
    };
    const updated = await ctx.memory.updateMemory(id, patch, { actor: 'user' });
    if (updated.mirrorStale) {
      ctx.logger.error(`记忆 ${id} 已更新，但 Markdown 镜像再生失败（已标记为陈旧）`);
    }
    return c.json({ memory: updated.entry, mirrorStale: updated.mirrorStale });
  });

  app.delete('/api/memory/:id', async (c: Context) => {
    const id = requireParam(c, 'id');
    const deleted = await ctx.memory.softDeleteMemory(id, { actor: 'user' });
    if (deleted.mirrorStale) {
      ctx.logger.error(`记忆 ${id} 已软删除，但 Markdown 镜像再生失败（已标记为陈旧）`);
    }
    return c.json({ memory: deleted.entry, mirrorStale: deleted.mirrorStale });
  });
}
