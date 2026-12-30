import type { Context, Hono } from 'hono';
import {
  ApprovalDecisionRequestSchema,
  ApprovalStatusSchema,
  CancelRunRequestSchema,
  SendMessageRequestSchema,
  SessionCreateRequestSchema,
  SessionPatchRequestSchema,
  ToolArtifactParamsSchema,
  ToolArtifactResponseSchema,
  UndoRequestSchema,
  type SendMessageResponse,
  type SessionDetailResponse,
  type ToolArtifactResponse,
  type UndoResponse,
} from '@cra2/protocol';
import {
  ConfigError,
  maskSecrets,
  readToolArtifact,
  type SessionRecord,
  type SessionRunResult,
} from '@cra2/core';
import type { ServerContext } from '../context.js';
import { ApiError } from '../errors.js';
import { parseWith, readJsonBody, requireParam, requireWorkspaceRecord } from '../http.js';
import {
  createDurableOrderer,
  DurableWaitTimeoutError,
  formatDurableSse,
  formatEphemeralSse,
} from '../sse.js';
import {
  toEventEnvelope,
  toMessageDto,
  toRunDto,
  toSessionDto,
  toTurnDto,
  toWorkspaceDto,
} from '../views.js';

function requireSession(ctx: ServerContext, sessionId: string): SessionRecord {
  const session = ctx.sessionService.getSession(sessionId);
  if (session === undefined) {
    throw new ApiError(404, 'session_not_found', `会话不存在：${sessionId}`);
  }
  return session;
}

function lastEventSeq(ctx: ServerContext, sessionId: string): number {
  return ctx.readModel.latestEventSeq(sessionId);
}

function validateModelRef(ctx: ServerContext, modelRef: string): void {
  if (ctx.options.llm !== undefined && ctx.config.getSnapshot().models === null) {
    return;
  }
  try {
    const resolved = ctx.config.resolveModel({ modelRef });
    if (resolved === null) {
      throw new ApiError(422, 'model_unavailable', `模型不可用：${modelRef}`);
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

function isReviewSession(ctx: ServerContext, sessionId: string): boolean {
  // 每条消息发送前都需判定；只做轻量查询，避免构造完整 SessionDetail 与计算 changes diff。
  return (
    ctx.readModel.listReviews({ sessionId }).length > 0 ||
    ctx.readModel.listRuns(sessionId).some((run) => run.kind === 'review')
  );
}

function buildSessionDetail(ctx: ServerContext, sessionId: string): SessionDetailResponse {
  const detail = ctx.readModel.getSessionDetail(sessionId);
  if (detail === undefined) {
    throw new ApiError(404, 'session_not_found', `会话不存在：${sessionId}`);
  }
  return {
    session: toSessionDto(detail.session),
    ...(detail.workspace !== undefined ? { workspace: toWorkspaceDto(detail.workspace) } : {}),
    messages: detail.messages.map(toMessageDto),
    turns: detail.turns.map(toTurnDto),
    runs: detail.runs.map(toRunDto),
    usage: detail.usage,
    callUsage: detail.callUsage,
    snapshots: detail.snapshots,
    pendingApprovals: detail.pendingApprovals,
    reviews: detail.reviews,
    changes: detail.changes,
    maxContextTokens: ctx.context.effectiveMaxContextTokens(sessionId),
  };
}

interface StartOutcome {
  runId: string;
  turnId: string;
  userMessageSeq: number;
}

function userMessageSeqForTurn(ctx: ServerContext, turn: { userMessageId?: string }): number {
  if (turn.userMessageId === undefined) {
    return 0;
  }
  return ctx.readModel.getMessage(turn.userMessageId)?.seq ?? 0;
}

/** Session CRUD, chat messages, SSE stream, undo/cancel, export and approvals. */
export function registerSessionRoutes(app: Hono, ctx: ServerContext): void {
  app.get('/api/sessions', (c: Context) => {
    const workspaceId = c.req.query('workspaceId');
    const includeArchivedRaw = c.req.query('includeArchived');
    const includeArchived = includeArchivedRaw === '1' || includeArchivedRaw === 'true';
    const sessions = ctx.sessionService.listSessions({
      ...(workspaceId !== undefined && workspaceId !== '' ? { workspaceId } : {}),
      includeArchived,
    });
    return c.json({ sessions: sessions.map(toSessionDto) });
  });

  app.post('/api/sessions', async (c: Context) => {
    const raw = await readJsonBody(c);
    const body = parseWith(SessionCreateRequestSchema, raw, '创建会话参数不正确');
    const workspace = requireWorkspaceRecord(ctx, body.workspaceId);
    if (body.modelRef !== undefined) {
      validateModelRef(ctx, body.modelRef);
    }
    const settings = ctx.config.readSettings().settings;
    const session = await ctx.sessionService.createSession({
      workspaceId: workspace.id,
      title: body.title ?? '新会话',
      modelRef: body.modelRef ?? ctx.defaultModelRef(),
      permissionMode: body.permissionMode ?? settings.permissionMode,
    });
    return c.json({ session: toSessionDto(session) }, 201);
  });

  app.get('/api/sessions/:id', (c: Context) => {
    return c.json(buildSessionDetail(ctx, requireParam(c, 'id')));
  });

  app.patch('/api/sessions/:id', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    let session = requireSession(ctx, sessionId);
    const raw = await readJsonBody(c);
    const body = parseWith(SessionPatchRequestSchema, raw, '会话更新参数不正确');
    // Validate every field before mutating anything so an invalid modelRef
    // cannot leave a partially applied title/permission update behind.
    if (body.modelRef !== undefined && body.modelRef !== session.modelRef) {
      validateModelRef(ctx, body.modelRef);
    }
    if (body.permissionMode !== undefined && body.permissionMode !== session.permissionMode) {
      // The active run captures its permission mode at start; reject mid-run
      // mode changes instead of advertising a switch that would not apply.
      if (
        ctx.getAgent(sessionId)?.agent.getActiveRunId() !== undefined ||
        ctx.readModel.findRunningRun(sessionId) !== undefined
      ) {
        throw new ApiError(
          409,
          'run_active',
          '会话运行进行中，不能切换权限模式；请等待当前运行结束或先取消运行',
        );
      }
    }
    const since = lastEventSeq(ctx, sessionId);
    let needsCompaction: boolean | undefined;
    try {
      if (body.title !== undefined && body.title !== session.title) {
        session = (await ctx.sessionService.renameSession(sessionId, body.title)) ?? session;
      }
      if (body.archived !== undefined && body.archived !== session.archived) {
        session = (await ctx.sessionService.setArchived(sessionId, body.archived)) ?? session;
      }
      if (body.permissionMode !== undefined && body.permissionMode !== session.permissionMode) {
        const switched = await ctx.sessionService.switchPermissionMode(sessionId, body.permissionMode);
        if (switched !== undefined) {
          session = switched.session;
          const runtime = ctx.getAgent(sessionId);
          if (runtime !== undefined) {
            try {
              runtime.permission.setMode(sessionId, switched.from, switched.to, 'user');
            } catch {
              // Audit-only bookkeeping; session state is already persisted.
            }
          }
        }
      }
      if (body.modelRef !== undefined && body.modelRef !== session.modelRef) {
        // Budgets are re-evaluated dynamically from the target model's
        // context_window inside switchModel; no global budget is materialized.
        const switched = await ctx.sessionService.switchModel(sessionId, {
          modelRef: body.modelRef,
        });
        session = switched.session;
        needsCompaction = switched.needsCompaction;
      }
    } finally {
      ctx.publishNewEvents(sessionId, since);
    }
    return c.json({
      session: toSessionDto(session),
      ...(needsCompaction !== undefined ? { needsCompaction } : {}),
    });
  });

  app.delete('/api/sessions/:id', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    if (ctx.isSessionDeleting(sessionId)) {
      throw new ApiError(409, 'session_deleting', '会话正在删除');
    }
    const runtime = ctx.getAgent(sessionId);
    if (runtime?.agent.getActiveRunId() !== undefined || ctx.readModel.findRunningRun(sessionId) !== undefined) {
      throw new ApiError(409, 'run_active', '运行进行中，不能删除会话');
    }
    ctx.markSessionDeleting(sessionId);
    try {
      if (ctx.getAgent(sessionId)?.agent.getActiveRunId() !== undefined) {
        throw new ApiError(409, 'run_active', '运行进行中，不能删除会话');
      }
      ctx.removeAgent(sessionId);
      const deleted = await ctx.sessionService.deleteSession(sessionId);
      return c.json({ deleted });
    } finally {
      ctx.unmarkSessionDeleting(sessionId);
    }
  });

  app.post('/api/sessions/:id/messages', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    const session = requireSession(ctx, sessionId);
    const raw = await readJsonBody(c);
    const body = parseWith(SendMessageRequestSchema, raw, '消息参数不正确');
    if (body.text.trim() === '') {
      throw new ApiError(422, 'validation_error', '消息内容不能为空');
    }
    if (ctx.isSessionDeleting(sessionId)) {
      throw new ApiError(409, 'session_deleting', '会话正在删除，无法发送消息');
    }
    if (isReviewSession(ctx, sessionId)) {
      throw new ApiError(
        409,
        'review_session_read_only',
        '该会话是代码审查会话（只读），不能在聊天中继续发送消息；请在审查页使用“一键进入修复会话”创建普通修复会话。',
      );
    }

    if (body.clientMessageId !== undefined) {
      const existing = ctx.readModel.getTurnByClientMessageId(sessionId, body.clientMessageId);
      if (existing !== undefined) {
        const response: SendMessageResponse = {
          runId: existing.runId ?? '',
          turnId: existing.id,
          userMessageSeq: userMessageSeqForTurn(ctx, existing),
          duplicate: true,
        };
        return c.json(response, 200);
      }
    }
    const runtime = ctx.getOrCreateAgent(sessionId);
    if (
      runtime.agent.getActiveRunId() !== undefined ||
      ctx.readModel.findRunningRun(sessionId) !== undefined
    ) {
      throw new ApiError(409, 'run_active', '会话已有活动运行，请等待完成或先取消');
    }
    ctx.ensureModelAvailable(session);

    const waiter = ctx.hub.waitForDurable(sessionId, (event) => event.type === 'turn.started', 30_000);
    let runPromise: Promise<SessionRunResult>;
    try {
      runPromise = runtime.agent.sendMessage({
        text: body.text,
        ...(body.clientMessageId !== undefined ? { clientMessageId: body.clientMessageId } : {}),
      });
    } catch (error) {
      waiter.cancel();
      throw error;
    }
    runPromise.catch((error: unknown) => {
      const message = error instanceof Error ? error.message : String(error);
      ctx.logger.error(`会话 ${sessionId} 运行异常: ${maskSecrets(message)}`);
    });
    type Outcome =
      | { kind: 'event'; event: Awaited<typeof waiter.promise> }
      | { kind: 'finished'; result: SessionRunResult }
      | { kind: 'failed'; error: unknown }
      | { kind: 'timeout' };
    let outcome: Outcome;
    try {
      // The waiter owns the single 30s timeout; a second timer raced it with a
      // generic rejection that mapped to internal_error before run_start_timeout.
      outcome = await Promise.race([
        waiter.promise.then(
          (event) => ({ kind: 'event' as const, event }),
          (error: unknown) => {
            if (error instanceof DurableWaitTimeoutError) {
              return { kind: 'timeout' as const };
            }
            throw error;
          },
        ),
        runPromise.then(
          (result) => ({ kind: 'finished' as const, result }),
          (error: unknown) => ({ kind: 'failed' as const, error }),
        ),
      ]);
    } finally {
      waiter.cancel();
    }
    if (outcome.kind === 'failed') {
      throw outcome.error;
    }
    if (outcome.kind === 'timeout') {
      throw new ApiError(500, 'run_start_timeout', '启动运行超时，请稍后重试或查看会话事件');
    }
    let started: StartOutcome;
    if (outcome.kind === 'event') {
      const data = outcome.event.data as { turnId?: unknown; userMessageSeq?: unknown };
      const turnId = typeof data.turnId === 'string' ? data.turnId : '';
      const runId = outcome.event.runId ?? ctx.readModel.findRunningRun(sessionId)?.id ?? '';
      const userMessageSeq = typeof data.userMessageSeq === 'number' ? data.userMessageSeq : 0;
      if (turnId === '' || runId === '') {
        throw new ApiError(500, 'run_start_failed', '运行已启动但缺少 turn 信息');
      }
      started = { runId, turnId, userMessageSeq };
    } else {
      const result = outcome.result;
      started = {
        runId: result.runId,
        turnId: result.turnId,
        userMessageSeq: userMessageSeqForTurn(ctx, result.turn),
      };
    }
    const response: SendMessageResponse = {
      runId: started.runId,
      turnId: started.turnId,
      userMessageSeq: started.userMessageSeq,
    };
    return c.json(response, 202);
  });

  app.post('/api/sessions/:id/cancel', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(CancelRunRequestSchema, raw, '取消参数不正确');
    const runtime = ctx.getAgent(sessionId);
    const cancelled = runtime?.agent.cancel(body.reason) ?? false;
    return c.json({ cancelled });
  });

  app.post('/api/sessions/:id/undo', async (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    if (ctx.isSessionDeleting(sessionId)) {
      throw new ApiError(409, 'session_deleting', '会话正在删除');
    }
    const raw = await readJsonBody(c, { allowEmpty: true });
    const body = parseWith(UndoRequestSchema, raw, '撤销参数不正确');
    const restoreFiles = body.restoreFiles === true;
    let result;
    const runtime = ctx.getAgent(sessionId);
    if (runtime !== undefined) {
      result = await runtime.agent.undoLastTurn({ restoreFiles });
    } else if (restoreFiles) {
      result = await ctx.getOrCreateAgent(sessionId).agent.undoLastTurn({ restoreFiles: true });
    } else {
      if (ctx.readModel.findRunningRun(sessionId) !== undefined) {
        throw new ApiError(409, 'run_active', '运行进行中，不能撤销上一轮');
      }
      const since = lastEventSeq(ctx, sessionId);
      result = await ctx.sessionService.undoLastTurn(sessionId, { restoreFiles: false });
      ctx.publishNewEvents(sessionId, since);
    }
    if (result === undefined) {
      const response: UndoResponse = { undone: false };
      return c.json(response);
    }
    const response: UndoResponse = {
      undone: true,
      turn: toTurnDto(result.turn),
      restoredFileChanges: result.restoredFileChanges,
      prefixChanged: result.prefixChanged,
      epoch: result.epoch,
    };
    return c.json(response);
  });

  app.get('/api/sessions/:id/stream', (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    let after = 0;
    const afterQuery = c.req.query('after');
    const lastEventId = c.req.header('last-event-id');
    // On an EventSource reconnect the browser-supplied Last-Event-ID is newer
    // than the static `after` query captured when the stream first opened.
    const rawAfter =
      lastEventId !== undefined && lastEventId.trim() !== '' ? lastEventId : afterQuery;
    if (rawAfter !== undefined && rawAfter.trim() !== '') {
      if (!/^\d+$/.test(rawAfter.trim())) {
        throw new ApiError(400, 'invalid_query', 'after / Last-Event-ID 必须是非负整数');
      }
      after = Number.parseInt(rawAfter.trim(), 10);
    }
    const encoder = new TextEncoder();
    const replay = ctx.readModel.listEvents(sessionId, { afterSeq: after });
    let cleanup: () => void = () => undefined;
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        let closed = false;
        let unsubscribe: () => void = () => undefined;
        let timer: ReturnType<typeof setInterval> | undefined;
        const signal = c.req.raw.signal;
        const close = (): void => {
          if (closed) {
            return;
          }
          closed = true;
          if (timer !== undefined) {
            clearInterval(timer);
          }
          unsubscribe();
          signal.removeEventListener('abort', onAbort);
          try {
            controller.close();
          } catch {
            // Stream already closed by the consumer.
          }
        };
        const onAbort = (): void => close();
        const send = (chunk: string): void => {
          if (closed) {
            return;
          }
          try {
            controller.enqueue(encoder.encode(chunk));
          } catch {
            close();
          }
        };
        cleanup = close;
        // Durable frames are delivered strictly in seq order. Route-level
        // batch publishes can interleave with live agent events; out-of-order
        // arrivals are buffered until the missing seq arrives.
        const orderer = createDurableOrderer(after, (event) => send(formatDurableSse(event)));
        for (const record of replay) {
          orderer.push(toEventEnvelope(record));
        }
        unsubscribe = ctx.hub.subscribe(sessionId, {
          onDurable: (event) => orderer.push(event),
          onEphemeral: (event) => {
            // Ephemeral deltas are droppable under backpressure; durable
            // events are replayed on reconnect instead.
            if (controller.desiredSize !== null && controller.desiredSize <= 0) {
              return;
            }
            send(formatEphemeralSse(event));
          },
        });
        if (ctx.heartbeatMs > 0) {
          timer = setInterval(() => send(': ping\n\n'), ctx.heartbeatMs);
          if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as unknown as { unref: () => void }).unref();
          }
        }
        signal.addEventListener('abort', onAbort, { once: true });
        if (signal.aborted) {
          close();
        }
      },
      cancel() {
        cleanup();
      },
    });
    return new Response(stream, {
      status: 200,
      headers: {
        'Content-Type': 'text/event-stream; charset=utf-8',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no',
      },
    });
  });

  app.get('/api/sessions/:id/events', (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    const afterRaw = c.req.query('after');
    let after: number | undefined;
    if (afterRaw !== undefined && afterRaw !== '') {
      if (!/^\d+$/.test(afterRaw)) {
        throw new ApiError(400, 'invalid_query', 'after 必须是非负整数');
      }
      after = Number.parseInt(afterRaw, 10);
    }
    const runId = c.req.query('runId');
    const events = ctx.readModel
      .listEvents(sessionId, {
        ...(after !== undefined ? { afterSeq: after } : {}),
        ...(runId !== undefined && runId !== '' ? { runId } : {}),
      })
      .map(toEventEnvelope);
    const latestSeq = ctx.readModel.latestEventSeq(sessionId);
    return c.json({ events, latestSeq });
  });

  app.get('/api/sessions/:id/artifacts/:toolCallId', (c: Context) => {
    // Validate both ids against the strict whitelist before touching the
    // session store or filesystem (rejects traversal/dot segments/odd chars).
    const params = parseWith(
      ToolArtifactParamsSchema,
      { sessionId: requireParam(c, 'id'), toolCallId: requireParam(c, 'toolCallId') },
      '完整输出标识参数不正确',
    );
    requireSession(ctx, params.sessionId);
    const artifact = readToolArtifact(ctx.dataDir, params.sessionId, params.toolCallId);
    switch (artifact.kind) {
      case 'invalid_id':
        throw new ApiError(
          422,
          'invalid_artifact_id',
          '完整输出标识格式不正确（仅允许字母、数字、下划线与连字符）',
        );
      case 'not_found':
        throw new ApiError(404, 'artifact_not_found', '完整输出不存在或已不可用');
      case 'too_large':
        throw new ApiError(
          413,
          'artifact_too_large',
          `完整输出超过预览/下载上限（${Math.round(artifact.maxBytes / (1024 * 1024))} MiB）`,
        );
      case 'not_text':
        throw new ApiError(422, 'artifact_not_text', '完整输出不是有效的文本内容，无法预览或下载');
      case 'ok': {
        // Response shape is validated against the shared protocol schema and
        // never includes a server filesystem path.
        const response: ToolArtifactResponse = ToolArtifactResponseSchema.parse({
          sessionId: params.sessionId,
          toolCallId: params.toolCallId,
          content: artifact.content,
          byteLength: artifact.byteLength,
        });
        c.header('Cache-Control', 'no-store');
        return c.json(response);
      }
    }
  });

  app.get('/api/sessions/:id/export', (c: Context) => {
    const sessionId = requireParam(c, 'id');
    requireSession(ctx, sessionId);
    const formatRaw = (c.req.query('format') ?? 'md').toLowerCase();
    const json = formatRaw === 'json';
    if (!json && formatRaw !== 'md' && formatRaw !== 'markdown') {
      throw new ApiError(422, 'invalid_query', 'format 仅支持 md 或 json');
    }
    const content = ctx.sessionService.exportSession(sessionId, json ? 'json' : 'md');
    const filename = `session-${sessionId}.${json ? 'json' : 'md'}`;
    return new Response(content, {
      status: 200,
      headers: {
        'Content-Type': json ? 'application/json; charset=utf-8' : 'text/markdown; charset=utf-8',
        'Content-Disposition': `attachment; filename="${filename}"`,
      },
    });
  });

  app.get('/api/approvals', (c: Context) => {
    const statusRaw = c.req.query('status');
    let status: ReturnType<typeof ApprovalStatusSchema.parse> | undefined;
    if (statusRaw !== undefined && statusRaw !== '') {
      const parsed = ApprovalStatusSchema.safeParse(statusRaw);
      if (!parsed.success) {
        throw new ApiError(422, 'invalid_query', 'status 必须是 pending|approved|denied|expired|cancelled');
      }
      status = parsed.data;
    }
    const sessionId = c.req.query('sessionId');
    const approvals = ctx.readModel.listApprovals({
      ...(status !== undefined ? { status } : {}),
      ...(sessionId !== undefined && sessionId !== '' ? { sessionId } : {}),
    });
    return c.json({ approvals });
  });

  app.post('/api/approvals/:id/decision', async (c: Context) => {
    const approvalId = requireParam(c, 'id');
    const raw = await readJsonBody(c);
    const body = parseWith(ApprovalDecisionRequestSchema, raw, '审批决定参数不正确');
    const approval = ctx.readModel.getApproval(approvalId);
    if (approval === undefined) {
      throw new ApiError(404, 'approval_not_found', `审批不存在：${approvalId}`);
    }
    if (approval.status !== 'pending') {
      throw new ApiError(409, 'approval_already_resolved', `审批已处理（当前状态：${approval.status}）`, {
        status: approval.status,
      });
    }
    const runtime = ctx.getAgent(approval.sessionId);
    if (runtime === undefined) {
      throw new ApiError(409, 'approval_not_active', '审批所属会话没有活动运行，无法处理');
    }
    try {
      const resolved = await runtime.agent.resolveApproval(approvalId, {
        allow: body.allow,
        scope: body.scope,
        ...(body.reason !== undefined ? { reason: body.reason } : {}),
      });
      return c.json({ approval: resolved });
    } catch (error) {
      if (error instanceof ApiError) {
        throw error;
      }
      const name = error instanceof Error ? error.name : '';
      if (name === 'AbortError') {
        throw new ApiError(409, 'approval_cancelled', '运行已结束，审批不再有效');
      }
      throw error;
    }
  });
}
