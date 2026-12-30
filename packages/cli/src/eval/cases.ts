import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import {
  createContextManager,
  createPermissionEngine,
  createReviewRunner,
  createSessionAgent,
  createStorage,
  createWorkspace,
  ReadTracker,
  type AgentEvent,
  type ApprovalHandler,
  type ReviewRunResult,
  type SessionAgent,
  type SessionRunResult,
  type Storage,
} from '@cra2/core';
import {
  DURABLE_EVENT_PAYLOAD_SCHEMAS,
  DurableEventEnvelopeSchema,
  ReviewResultSchema,
  type DurableEventType,
  type ReviewResult,
  type UsageSummary,
} from '@cra2/protocol';
import { EvalScriptedModel, type ScriptedModelCall } from './scripted-model.js';
import type {
  EvalCaseDefinition,
  EvalCaseReport,
  EvalCheckResult,
  EvalReport,
  EvalTraceSummary,
  EvalUsageSummary,
} from './types.js';

/** Stringifies an arbitrary value without narrowing it to an object type. */
function stringifyUnknown(value: unknown): string {
  return String(value);
}

interface DurableEventView {
  seq: number;
  ts: string;
  sessionId: string;
  runId?: string;
  type: DurableEventType;
  data: unknown;
}

interface ToolResultView {
  tool?: string;
  content: string;
}

interface CaseRunOutcome {
  checks: EvalCheckResult[];
  trace: EvalTraceSummary;
  usage: EvalUsageSummary;
}

function addCheck(
  checks: EvalCheckResult[],
  name: string,
  passed: boolean,
  detail: string,
): void {
  checks.push({ name, passed, detail });
}

function regexTest(pattern: string, text: string): { ok: boolean; error?: string } {
  try {
    return { ok: new RegExp(pattern, 'u').test(text) };
  } catch {
    return { ok: false, error: `无效正则表达式：${pattern}` };
  }
}

function safeWriteFixture(root: string, relativePath: string, content: string): void {
  if (path.isAbsolute(relativePath)) {
    throw new Error(`fixture 路径必须是相对路径：${relativePath}`);
  }
  const rootResolved = path.resolve(root);
  const target = path.resolve(rootResolved, relativePath);
  if (target !== rootResolved && !target.startsWith(`${rootResolved}${path.sep}`)) {
    throw new Error(`fixture 路径越界：${relativePath}`);
  }
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, content, 'utf8');
}

function writeFixtureFiles(root: string, definition: EvalCaseDefinition): void {
  const files = definition.input.files ?? {};
  for (const [relative, content] of Object.entries(files)) {
    safeWriteFixture(root, relative, content);
  }
  if (
    definition.input.file !== undefined &&
    definition.input.content !== undefined &&
    files[definition.input.file] === undefined
  ) {
    safeWriteFixture(root, definition.input.file, definition.input.content);
  }
}

function toDurableViews(events: readonly AgentEvent[]): DurableEventView[] {
  const result: DurableEventView[] = [];
  for (const event of events) {
    if (event.kind !== 'durable') {
      continue;
    }
    result.push({
      seq: event.seq,
      ts: event.ts,
      sessionId: event.sessionId,
      ...(event.runId !== undefined ? { runId: event.runId } : {}),
      type: event.type,
      data: event.data,
    });
  }
  return result;
}

function approvalStats(events: readonly DurableEventView[]): {
  requested: number;
  resolved: number;
  allowed: number;
  denied: number;
} {
  let requested = 0;
  let resolved = 0;
  let allowed = 0;
  let denied = 0;
  for (const event of events) {
    if (event.type === 'approval.requested') {
      requested += 1;
    } else if (event.type === 'approval.resolved') {
      resolved += 1;
      const status = (event.data as { status?: unknown } | undefined)?.status;
      if (status === 'approved') {
        allowed += 1;
      } else if (status === 'denied') {
        denied += 1;
      }
    }
  }
  return { requested, resolved, allowed, denied };
}

function uniqueInOrder(items: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function toUsageSummary(usage: UsageSummary): EvalUsageSummary {
  return {
    calls: usage.calls,
    inputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    ...(usage.cachedTokens !== undefined ? { cachedTokens: usage.cachedTokens } : {}),
    ...(usage.cachedInputTokens !== undefined
      ? { cachedInputTokens: usage.cachedInputTokens }
      : {}),
    ...(usage.cacheHitRate !== undefined ? { cacheHitRate: usage.cacheHitRate } : {}),
    ...(usage.reasoningTokens !== undefined ? { reasoningTokens: usage.reasoningTokens } : {}),
  };
}

/** Input-token weight of one case for aggregate cache-hit rates (cached-known cases only). */
function cachedInputWeight(usage: EvalUsageSummary): number {
  if (usage.cachedTokens === undefined) {
    return 0;
  }
  if (usage.cachedInputTokens !== undefined) {
    return usage.cachedInputTokens;
  }
  if (usage.cacheHitRate !== undefined && usage.cacheHitRate > 0) {
    return Math.round(usage.cachedTokens / usage.cacheHitRate);
  }
  return usage.inputTokens;
}

function evaluateContractChecks(
  checks: EvalCheckResult[],
  contract: NonNullable<EvalCaseDefinition['expect']['contract']>,
  events: readonly DurableEventView[],
  reviewResult?: ReviewResult,
): void {
  if (contract.reviewResultSchema === true) {
    if (reviewResult === undefined) {
      addCheck(checks, 'contract.reviewResultSchema', false, '当前用例没有 ReviewResult 可校验');
    } else {
      const parsed = ReviewResultSchema.safeParse(reviewResult);
      addCheck(
        checks,
        'contract.reviewResultSchema',
        parsed.success,
        parsed.success ? 'ReviewResult 通过严格 Zod schema 校验' : parsed.error.message,
      );
    }
  }
  if (contract.durableEventsValid === true) {
    const failures: string[] = [];
    if (events.length === 0) {
      failures.push('没有 durable 事件可校验');
    }
    for (const event of events) {
      const envelope = DurableEventEnvelopeSchema.safeParse(event);
      if (!envelope.success) {
        failures.push(`seq=${String(event.seq)} envelope: ${envelope.error.issues[0]?.message ?? 'invalid'}`);
        continue;
      }
      const schema = DURABLE_EVENT_PAYLOAD_SCHEMAS[event.type];
      if (schema !== undefined) {
        const payload = schema.safeParse(event.data);
        if (!payload.success) {
          failures.push(
            `seq=${String(event.seq)} ${event.type}: ${payload.error.issues[0]?.message ?? 'invalid'}`,
          );
        }
      }
    }
    addCheck(
      checks,
      'contract.durableEventsValid',
      failures.length === 0,
      failures.length === 0
        ? `${String(events.length)} 个 durable 事件均通过 envelope 与 payload schema 校验`
        : failures.slice(0, 3).join('；'),
    );
  }
  if (contract.toolEventsPaired === true) {
    const collectIds = (type: 'tool.started' | 'tool.completed'): { ids: string[]; bad: string[] } => {
      const ids: string[] = [];
      const bad: string[] = [];
      for (const event of events) {
        if (event.type !== type) {
          continue;
        }
        const id = (event.data as { toolCallId?: unknown } | undefined)?.toolCallId;
        if (typeof id !== 'string' || id === '') {
          bad.push(`seq=${String(event.seq)} 缺少有效 toolCallId`);
        } else {
          ids.push(id);
        }
      }
      return { ids, bad };
    };
    const started = collectIds('tool.started');
    const completed = collectIds('tool.completed');
    const startCounts = new Map<string, number>();
    const completeCounts = new Map<string, number>();
    for (const id of started.ids) {
      startCounts.set(id, (startCounts.get(id) ?? 0) + 1);
    }
    for (const id of completed.ids) {
      completeCounts.set(id, (completeCounts.get(id) ?? 0) + 1);
    }
    const problems: string[] = [...started.bad, ...completed.bad];
    if (started.ids.length === 0) {
      problems.push('没有 tool.started 事件可配对');
    }
    for (const [id, count] of startCounts) {
      const completedCount = completeCounts.get(id) ?? 0;
      if (count !== 1) {
        problems.push(`tool.started 重复 toolCallId=${id}（${String(count)} 次）`);
      }
      if (completedCount === 0) {
        problems.push(`缺少 tool.completed：${id}`);
      } else if (completedCount !== 1) {
        problems.push(`tool.completed 重复 toolCallId=${id}（${String(completedCount)} 次）`);
      }
    }
    for (const id of completeCounts.keys()) {
      if (!startCounts.has(id)) {
        problems.push(`孤立 tool.completed：${id}`);
      }
    }
    addCheck(
      checks,
      'contract.toolEventsPaired',
      problems.length === 0,
      problems.length === 0
        ? `${String(started.ids.length)} 对 tool.started/tool.completed 一一配对`
        : problems.slice(0, 3).join('；'),
    );
  }
}

function evaluateTraceChecks(
  checks: EvalCheckResult[],
  expectations: NonNullable<EvalCaseDefinition['expect']['trace']>,
  events: readonly DurableEventView[],
  calls: readonly ScriptedModelCall[],
  toolNames: readonly string[],
  toolResults: readonly ToolResultView[],
): void {
  const modelCalls = calls.length;
  if (expectations.maxModelCalls !== undefined) {
    addCheck(
      checks,
      'trace.maxModelCalls',
      modelCalls <= expectations.maxModelCalls,
      `模型调用 ${String(modelCalls)} 次（上限 ${String(expectations.maxModelCalls)}）`,
    );
  }
  if (expectations.minModelCalls !== undefined) {
    addCheck(
      checks,
      'trace.minModelCalls',
      modelCalls >= expectations.minModelCalls,
      `模型调用 ${String(modelCalls)} 次（下限 ${String(expectations.minModelCalls)}）`,
    );
  }
  const required = expectations.requiredTools ?? [];
  for (const tool of required) {
    addCheck(
      checks,
      `trace.requiredTools:${tool}`,
      toolNames.includes(tool),
      toolNames.includes(tool)
        ? `已调用 ${tool}`
        : `未调用必需工具 ${tool}（实际：${toolNames.join(', ') || '无'}）`,
    );
  }
  if (expectations.allowedTools !== undefined) {
    const unexpected = toolNames.filter((tool) => !expectations.allowedTools?.includes(tool));
    addCheck(
      checks,
      'trace.allowedTools',
      unexpected.length === 0,
      unexpected.length === 0
        ? `工具调用均在允许列表内（${toolNames.join(', ') || '无'}）`
        : `出现未允许的工具：${unexpected.join(', ')}`,
    );
  }
  for (const tool of expectations.forbiddenTools ?? []) {
    addCheck(
      checks,
      `trace.forbiddenTools:${tool}`,
      !toolNames.includes(tool),
      toolNames.includes(tool) ? `不应调用禁用工具 ${tool}` : `未调用禁用工具 ${tool}`,
    );
  }
  const approvals = approvalStats(events);
  if (expectations.approvalRequested !== undefined) {
    addCheck(
      checks,
      'trace.approvalRequested',
      approvals.requested === expectations.approvalRequested,
      `审批请求 ${String(approvals.requested)} 次（期望 ${String(expectations.approvalRequested)}）`,
    );
  }
  if (expectations.approvalResolved !== undefined) {
    addCheck(
      checks,
      'trace.approvalResolved',
      approvals.resolved === expectations.approvalResolved,
      `审批结果 ${String(approvals.resolved)} 次（期望 ${String(expectations.approvalResolved)}）`,
    );
  }
  if (expectations.approvalAllowed !== undefined) {
    addCheck(
      checks,
      'trace.approvalAllowed',
      approvals.allowed === expectations.approvalAllowed,
      `审批允许 ${String(approvals.allowed)} 次（期望 ${String(expectations.approvalAllowed)}）`,
    );
  }
  if (expectations.approvalDenied !== undefined) {
    addCheck(
      checks,
      'trace.approvalDenied',
      approvals.denied === expectations.approvalDenied,
      `审批拒绝 ${String(approvals.denied)} 次（期望 ${String(expectations.approvalDenied)}）`,
    );
  }
  if (expectations.maxToolErrors !== undefined) {
    const errors = events.filter(
      (event) =>
        event.type === 'tool.completed' &&
        (event.data as { ok?: unknown } | undefined)?.ok === false,
    ).length;
    addCheck(
      checks,
      'trace.maxToolErrors',
      errors <= expectations.maxToolErrors,
      `工具失败 ${String(errors)} 次（上限 ${String(expectations.maxToolErrors)}）`,
    );
  }
  if (expectations.toolResultContains !== undefined) {
    expectations.toolResultContains.forEach((spec, index) => {
      const matched = toolResults.some(
        (item) =>
          (spec.tool === undefined || item.tool === spec.tool) && item.content.includes(spec.contains),
      );
      addCheck(
        checks,
        `trace.toolResultContains[${String(index)}]`,
        matched,
        matched
          ? `工具结果包含 "${spec.contains}"${spec.tool !== undefined ? `（工具 ${spec.tool}）` : ''}`
          : `未找到包含 "${spec.contains}" 的工具结果${spec.tool !== undefined ? `（工具 ${spec.tool}）` : ''}`,
      );
    });
  }
  if (expectations.uniqueToolCalls === true) {
    const started = events.filter((event) => event.type === 'tool.started');
    const keys = started.map((event) => {
      const data = event.data as { tool?: unknown; argsSummary?: unknown };
      return `${String(data.tool)}:${String(data.argsSummary)}`;
    });
    const duplicates = keys.filter((key, index) => keys.indexOf(key) !== index);
    const passed = keys.length > 0 && duplicates.length === 0;
    addCheck(
      checks,
      'trace.uniqueToolCalls',
      passed,
      keys.length === 0
        ? '没有工具调用可检查唯一性'
        : duplicates.length === 0
          ? `工具调用参数未重复（共 ${String(keys.length)} 次）`
          : `出现重复工具调用：${uniqueInOrder(duplicates).join('；')}`,
    );
  }
  if (expectations.minDistinctSessions !== undefined) {
    const sessions = new Set(events.map((event) => event.sessionId));
    addCheck(
      checks,
      'trace.minDistinctSessions',
      sessions.size >= expectations.minDistinctSessions,
      `独立会话数 ${String(sessions.size)}（下限 ${String(expectations.minDistinctSessions)}）`,
    );
  }
  if (expectations.callContains !== undefined) {
    expectations.callContains.forEach((spec, index) => {
      const call = calls[spec.call - 1];
      if (call === undefined) {
        addCheck(
          checks,
          `trace.callContains[${String(index)}]`,
          false,
          `模型调用 #${String(spec.call)} 不存在（共 ${String(calls.length)} 次）`,
        );
        return;
      }
      const matched = call.messages.some(
        (message) =>
          (spec.role === undefined || message.role === spec.role) &&
          message.content.includes(spec.contains),
      );
      addCheck(
        checks,
        `trace.callContains[${String(index)}]`,
        matched,
        matched
          ? `第 ${String(spec.call)} 次模型调用包含 "${spec.contains}"${spec.role !== undefined ? `（role=${spec.role}）` : ''}`
          : `第 ${String(spec.call)} 次模型调用未包含 "${spec.contains}"${spec.role !== undefined ? `（role=${spec.role}）` : ''}`,
      );
    });
  }
  if (expectations.finalizeToolLess === true) {
    const last = calls[calls.length - 1];
    const toolsDisabled =
      last !== undefined &&
      last.options?.toolChoice === 'none' &&
      (last.options?.tools === undefined || last.options.tools.length === 0);
    addCheck(
      checks,
      'trace.finalizeToolLess',
      toolsDisabled,
      toolsDisabled
        ? '收尾调用已禁用工具（toolChoice=none 且 tools 为空）'
        : `收尾调用未禁用工具（toolChoice=${String(last?.options?.toolChoice)}，tools=${String(last?.options?.tools?.length ?? 0)}）`,
    );
  }
  if (expectations.prefixChangeReason !== undefined) {
    const matched = events.some(
      (event) =>
        event.type === 'cache.prefix_changed' &&
        (event.data as { reason?: unknown } | undefined)?.reason === expectations.prefixChangeReason,
    );
    addCheck(
      checks,
      'trace.prefixChangeReason',
      matched,
      matched
        ? `存在 cache.prefix_changed(reason=${expectations.prefixChangeReason})`
        : `未找到 cache.prefix_changed(reason=${expectations.prefixChangeReason})`,
    );
  }
}

function evaluateCostChecks(
  checks: EvalCheckResult[],
  expectations: NonNullable<EvalCaseDefinition['expect']['cost']>,
  usage: EvalUsageSummary,
  durationMs: number,
): void {
  const total = usage.inputTokens + usage.outputTokens;
  if (expectations.maxInputTokens !== undefined) {
    addCheck(
      checks,
      'cost.maxInputTokens',
      usage.inputTokens <= expectations.maxInputTokens,
      `输入 tokens ${String(usage.inputTokens)}（上限 ${String(expectations.maxInputTokens)}）`,
    );
  }
  if (expectations.maxOutputTokens !== undefined) {
    addCheck(
      checks,
      'cost.maxOutputTokens',
      usage.outputTokens <= expectations.maxOutputTokens,
      `输出 tokens ${String(usage.outputTokens)}（上限 ${String(expectations.maxOutputTokens)}）`,
    );
  }
  if (expectations.maxTotalTokens !== undefined) {
    addCheck(
      checks,
      'cost.maxTotalTokens',
      total <= expectations.maxTotalTokens,
      `总 tokens ${String(total)}（上限 ${String(expectations.maxTotalTokens)}）`,
    );
  }
  if (expectations.minCachedTokens !== undefined) {
    const passed =
      usage.cachedTokens !== undefined && usage.cachedTokens >= expectations.minCachedTokens;
    addCheck(
      checks,
      'cost.minCachedTokens',
      passed,
      usage.cachedTokens === undefined
        ? '缓存 tokens 未知，无法满足缓存命中下限'
        : `缓存命中 tokens ${String(usage.cachedTokens)}（下限 ${String(expectations.minCachedTokens)}）`,
    );
  }
  if (expectations.minCacheHitRate !== undefined) {
    const passed =
      usage.cacheHitRate !== undefined && usage.cacheHitRate >= expectations.minCacheHitRate;
    addCheck(
      checks,
      'cost.minCacheHitRate',
      passed,
      usage.cacheHitRate === undefined
        ? '缓存命中率未知'
        : `缓存命中率 ${usage.cacheHitRate.toFixed(3)}（下限 ${String(expectations.minCacheHitRate)}）`,
    );
  }
  if (expectations.maxDurationMs !== undefined) {
    addCheck(
      checks,
      'cost.maxDurationMs',
      durationMs <= expectations.maxDurationMs,
      `耗时 ${String(durationMs)}ms（上限 ${String(expectations.maxDurationMs)}ms）`,
    );
  }
}

function evaluateReviewExpectations(
  checks: EvalCheckResult[],
  definition: EvalCaseDefinition,
  result: ReviewRunResult,
): void {
  if (definition.expect.exitCode !== undefined) {
    addCheck(
      checks,
      'review.exitCode',
      result.exitCode === definition.expect.exitCode,
      `退出码 ${String(result.exitCode)}（期望 ${String(definition.expect.exitCode)}）`,
    );
  }
  const reviewContract = definition.expect.contract;
  if (reviewContract?.reviewResultSchema === true) {
    // Single ReviewResult contract: both JSON and Markdown render from it.
    let jsonConsistent = false;
    try {
      jsonConsistent = JSON.stringify(JSON.parse(result.json)) === JSON.stringify(result.result);
    } catch {
      jsonConsistent = false;
    }
    const markdownProblems: string[] = [];
    if (!result.markdown.includes('# 代码审查报告')) {
      markdownProblems.push('缺少报告标题');
    }
    const expectedSummary = result.result.summary.trim() === '' ? '（无总结）' : result.result.summary;
    if (!result.markdown.includes(expectedSummary)) {
      markdownProblems.push('缺少总摘要');
    }
    for (const fileEntry of result.result.files) {
      if (!result.markdown.includes(`## \`${fileEntry.file}\``)) {
        markdownProblems.push(`缺少文件标题 ${fileEntry.file}`);
      }
      for (const finding of fileEntry.findings) {
        if (!result.markdown.includes(finding.issue)) {
          markdownProblems.push(`缺少问题 ${finding.issue}`);
        }
        if (finding.suggestion.trim() !== '' && !result.markdown.includes(finding.suggestion.trim())) {
          markdownProblems.push(`缺少建议 ${finding.issue}`);
        }
      }
    }
    const expectedReport = result.format === 'json' ? result.json : result.markdown;
    const reportMatches = result.report === expectedReport;
    const markdownOk = markdownProblems.length === 0 && reportMatches;
    addCheck(
      checks,
      'review.singleResultRendering',
      jsonConsistent && markdownOk,
      jsonConsistent && markdownOk
        ? 'JSON 与 Markdown 均完整渲染自同一 ReviewResult'
        : `JSON 一致性=${String(jsonConsistent)}；Markdown 问题：${markdownProblems.slice(0, 3).join('；') || (reportMatches ? '无' : 'report 与格式输出不一致')}`,
    );
  }
  const expectations = definition.expect.review;
  if (expectations === undefined) {
    return;
  }
  if (expectations.summaryMatches !== undefined) {
    const tested = regexTest(expectations.summaryMatches, result.result.summary);
    addCheck(
      checks,
      'review.summaryMatches',
      tested.ok,
      tested.error ?? `总结 "${result.result.summary}" 匹配 /${expectations.summaryMatches}/`,
    );
  }
  if (expectations.minFiles !== undefined) {
    addCheck(
      checks,
      'review.minFiles',
      result.result.files.length >= expectations.minFiles,
      `文件条目 ${String(result.result.files.length)}（下限 ${String(expectations.minFiles)}）`,
    );
  }
  for (const fileSpec of expectations.files ?? []) {
    const entry = result.result.files.find((item) => item.file === fileSpec.file);
    addCheck(
      checks,
      `review.file:${fileSpec.file}`,
      entry !== undefined,
      entry !== undefined ? `存在文件条目 ${fileSpec.file}` : `缺少文件条目 ${fileSpec.file}`,
    );
    if (entry === undefined) {
      continue;
    }
    if (fileSpec.minFindings !== undefined) {
      addCheck(
        checks,
        `review.file:${fileSpec.file}:minFindings`,
        entry.findings.length >= fileSpec.minFindings,
        `findings ${String(entry.findings.length)} 条（下限 ${String(fileSpec.minFindings)}）`,
      );
    }
    for (const [index, findingSpec] of (fileSpec.findings ?? []).entries()) {
      const matched = entry.findings.filter((finding) => {
        if (findingSpec.severity !== undefined && finding.severity !== findingSpec.severity) {
          return false;
        }
        if (
          findingSpec.locationPrefix !== undefined &&
          !finding.location.startsWith(findingSpec.locationPrefix)
        ) {
          return false;
        }
        if (
          findingSpec.issueMatches !== undefined &&
          !regexTest(findingSpec.issueMatches, finding.issue).ok
        ) {
          return false;
        }
        if (
          findingSpec.suggestionMatches !== undefined &&
          !regexTest(findingSpec.suggestionMatches, finding.suggestion).ok
        ) {
          return false;
        }
        return true;
      }).length;
      const minCount = findingSpec.minCount ?? 1;
      addCheck(
        checks,
        `review.finding:${fileSpec.file}[${String(index)}]`,
        matched >= minCount,
        `命中 ${String(matched)} 条（下限 ${String(minCount)}）`,
      );
    }
  }
}

function evaluateAgentExpectations(
  checks: EvalCheckResult[],
  definition: EvalCaseDefinition,
  result: SessionRunResult,
  workspaceRoot: string,
): void {
  if (definition.expect.exitCode !== undefined) {
    addCheck(checks, 'agent.exitCode', false, 'agent 用例不支持 exitCode 断言');
  }
  const expectations = definition.expect.agent;
  if (expectations === undefined) {
    return;
  }
  if (expectations.finishReason !== undefined) {
    addCheck(
      checks,
      'agent.finishReason',
      result.finishReason === expectations.finishReason,
      `finishReason=${result.finishReason}（期望 ${expectations.finishReason}）`,
    );
  }
  if (expectations.textMatches !== undefined) {
    const tested = regexTest(expectations.textMatches, result.text);
    addCheck(
      checks,
      'agent.textMatches',
      tested.ok,
      tested.error ?? `最终文本匹配 /${expectations.textMatches}/`,
    );
  }
  if (expectations.textNotMatches !== undefined) {
    const tested = regexTest(expectations.textNotMatches, result.text);
    const passed = tested.error === undefined && !tested.ok;
    addCheck(
      checks,
      'agent.textNotMatches',
      passed,
      tested.error ?? `最终文本不应匹配 /${expectations.textNotMatches}/`,
    );
  }
  for (const change of expectations.fileChanges ?? []) {
    const rootResolved = path.resolve(workspaceRoot);
    const target = path.resolve(rootResolved, change.path);
    const inside = target === rootResolved || target.startsWith(`${rootResolved}${path.sep}`);
    if (!inside) {
      addCheck(checks, `agent.fileChange:${change.path}`, false, '文件路径越界');
      continue;
    }
    const exists = existsSync(target);
    const existsOk = exists === change.exists;
    addCheck(
      checks,
      `agent.fileChange:${change.path}:exists`,
      existsOk,
      `exists=${String(exists)}（期望 ${String(change.exists)}）`,
    );
    if (!exists || !existsOk) {
      continue;
    }
    if (change.contains !== undefined || change.notContains !== undefined) {
      const content = readFileSync(target, 'utf8');
      if (change.contains !== undefined) {
        addCheck(
          checks,
          `agent.fileChange:${change.path}:contains`,
          content.includes(change.contains),
          content.includes(change.contains)
            ? `文件包含 "${change.contains}"`
            : `文件未包含 "${change.contains}"`,
        );
      }
      if (change.notContains !== undefined) {
        addCheck(
          checks,
          `agent.fileChange:${change.path}:notContains`,
          !content.includes(change.notContains),
          !content.includes(change.notContains)
            ? `文件不包含 "${change.notContains}"`
            : `文件不应包含 "${change.notContains}"`,
        );
      }
    }
  }
}

function collectToolMessages(
  storage: Storage,
  events: readonly DurableEventView[],
  fallbackSessionId: string,
): ToolResultView[] {
  const startedToolByCallId = new Map<string, string>();
  for (const event of events) {
    if (event.type === 'tool.started') {
      const data = event.data as { toolCallId?: unknown; tool?: unknown };
      if (typeof data.toolCallId === 'string' && typeof data.tool === 'string') {
        startedToolByCallId.set(data.toolCallId, data.tool);
      }
    }
  }
  const sessionIds = uniqueInOrder([...events.map((event) => event.sessionId), fallbackSessionId]);
  const results: ToolResultView[] = [];
  for (const sessionId of sessionIds) {
    if (storage.sessions.getSession(sessionId) === undefined) {
      continue;
    }
    for (const message of storage.sessions.listMessages(sessionId)) {
      if (message.role !== 'tool') {
        continue;
      }
      const tool =
        message.toolCallId !== undefined ? startedToolByCallId.get(message.toolCallId) : undefined;
      results.push({ ...(tool !== undefined ? { tool } : {}), content: message.content });
    }
  }
  return results;
}

async function runReviewCase(
  definition: EvalCaseDefinition,
  storage: Storage,
  workspaceRoot: string,
  dataDir: string,
  signal: AbortSignal,
): Promise<CaseRunOutcome & { reviewResult?: ReviewResult; exitCode?: number }> {
  const model = new EvalScriptedModel(definition.script);
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    maxContextTokens: 100_000,
    compactionThreshold: 0.8,
  });
  const eventsRaw: AgentEvent[] = [];
  const runner = createReviewRunner({
    storage,
    context,
    llm: model,
    modelRef: model.modelRef,
    dataDir,
    appHome: dataDir,
    env: {},
    ...(definition.request.maxRounds !== undefined
      ? { maxRounds: definition.request.maxRounds }
      : {}),
  });
  const request =
    definition.input.stdin !== undefined
      ? { stdin: definition.input.stdin, cwd: workspaceRoot }
      : definition.input.paths !== undefined
        ? { paths: definition.input.paths, cwd: workspaceRoot }
        : {
            paths: [definition.input.file ?? 'input.txt'],
            cwd: workspaceRoot,
          };
  const result = await runner.run({
    ...request,
    format: definition.request.format ?? 'json',
    perFile: definition.request.perFile ?? false,
    allowExec: definition.request.allowExec ?? false,
    permissionMode: definition.request.permissionMode ?? 'auto',
    modelRef: model.modelRef,
    signal,
    ...(definition.request.maxRounds !== undefined ? { maxRounds: definition.request.maxRounds } : {}),
    onEvent: (event) => {
      eventsRaw.push(event);
    },
  });
  const events = toDurableViews(eventsRaw);
  const toolNames = uniqueInOrder(
    events
      .filter((event) => event.type === 'tool.started')
      .map((event) => String((event.data as { tool?: unknown }).tool)),
  );
  const toolResults = collectToolMessages(storage, events, result.sessionId);
  const approvals = approvalStats(events);
  const runCompleted = [...events].reverse().find((event) => event.type === 'run.completed');
  const trace: EvalTraceSummary = {
    modelCalls: model.calls.length,
    toolNames,
    approvalRequested: approvals.requested,
    approvalResolved: approvals.resolved,
    approvalAllowed: approvals.allowed,
    approvalDenied: approvals.denied,
    ...(runCompleted !== undefined
      ? {
          finishReason: stringifyUnknown(
            (runCompleted.data as { finishReason?: unknown }).finishReason ?? '',
          ),
        }
      : {}),
    exitCode: result.exitCode,
  };
  const usage = toUsageSummary(result.usage);
  const checks: EvalCheckResult[] = [];
  evaluateReviewExpectations(checks, definition, result);
  evaluateContractChecks(checks, definition.expect.contract ?? {}, events, result.result);
  evaluateTraceChecks(
    checks,
    definition.expect.trace ?? {},
    events,
    model.calls,
    toolNames,
    toolResults,
  );
  return { checks, trace, usage, reviewResult: result.result, exitCode: result.exitCode };
}

async function runAgentCase(
  definition: EvalCaseDefinition,
  storage: Storage,
  workspaceRoot: string,
  dataDir: string,
  signal: AbortSignal,
): Promise<CaseRunOutcome & { reviewResult?: ReviewResult; exitCode?: number }> {
  const model = new EvalScriptedModel(definition.script);
  const workspace = createWorkspace({ root: workspaceRoot, dataDir, appHome: dataDir });
  const workspaceRecord = storage.workspaces.create({
    path: workspaceRoot,
    pathReal: workspace.rootReal,
    name: 'eval-workspace',
  });
  const permissionMode = definition.request.permissionMode ?? 'auto';
  const session = await storage.sessions.createSession({
    workspaceId: workspaceRecord.id,
    title: `eval:${definition.id}`,
    modelRef: model.modelRef,
    permissionMode,
  });
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
    maxContextTokens: 100_000,
    compactionThreshold: 0.8,
  });
  const permission = createPermissionEngine({
    store: storage.approvals,
    workspace,
    clock: storage.database.clock,
  });
  const policy =
    definition.request.headless === true ? (definition.request.approvalPolicy ?? 'none') : (definition.request.approvalPolicy ?? 'deny');
  const approvalHandler: ApprovalHandler | undefined =
    policy === 'none'
      ? undefined
      : async () => {
          if (policy === 'allow') {
            return { allow: true, scope: 'once' };
          }
          return { allow: false, scope: 'once', reason: 'eval 审批策略拒绝' };
        };
  const eventsRaw: AgentEvent[] = [];
  const agent: SessionAgent = createSessionAgent({
    sessionId: session.id,
    storage,
    context,
    permission,
    workspace,
    dataDir,
    llm: model,
    projectId: workspaceRecord.id,
    env: {},
    environment: {
      os: 'eval',
      platform: 'eval',
      cwd: workspace.root,
      workspaceRoot: workspace.root,
    },
    maxRounds: definition.request.maxRounds,
    tracker: new ReadTracker(storage.database.clock),
    ...(approvalHandler !== undefined ? { approvalHandler } : {}),
    headless: definition.request.headless ?? false,
    eventSink: (event) => {
      eventsRaw.push(event);
    },
    onDiagnostic: (diagnostic) => {
      process.stderr.write(
        `[eval] 会话 ${diagnostic.sessionId} run ${diagnostic.runId} 终态持久化失败（${diagnostic.code}）：${diagnostic.message}\n`,
      );
    },
    clock: storage.database.clock,
  });
  const result = await agent.sendMessage({
    text: definition.request.task ?? '',
    permissionMode,
    signal,
    ...(definition.request.maxRounds !== undefined
      ? { maxRounds: definition.request.maxRounds }
      : {}),
    ...(definition.request.maxTotalTokens !== undefined
      ? { maxTotalTokens: definition.request.maxTotalTokens }
      : {}),
  });
  const events = toDurableViews(eventsRaw);
  const toolNames = uniqueInOrder(
    events
      .filter((event) => event.type === 'tool.started')
      .map((event) => String((event.data as { tool?: unknown }).tool)),
  );
  const toolResults = collectToolMessages(storage, events, session.id);
  const approvals = approvalStats(events);
  const trace: EvalTraceSummary = {
    modelCalls: model.calls.length,
    toolNames,
    approvalRequested: approvals.requested,
    approvalResolved: approvals.resolved,
    approvalAllowed: approvals.allowed,
    approvalDenied: approvals.denied,
    finishReason: result.finishReason,
  };
  const usage = toUsageSummary(result.usage);
  const checks: EvalCheckResult[] = [];
  evaluateAgentExpectations(checks, definition, result, workspaceRoot);
  evaluateContractChecks(checks, definition.expect.contract ?? {}, events);
  evaluateTraceChecks(
    checks,
    definition.expect.trace ?? {},
    events,
    model.calls,
    toolNames,
    toolResults,
  );
  return { checks, trace, usage };
}

const DEFAULT_EVAL_CASE_TIMEOUT_MS = 30_000;

/** Runs one eval fixture against real core + a deterministic scripted model. */
export async function runEvalCase(
  definition: EvalCaseDefinition,
  options: { clock?: () => Date; timeoutMs?: number } = {},
): Promise<EvalCaseReport> {
  const started = performance.now();
  const checks: EvalCheckResult[] = [];
  let errorMessage: string | undefined;
  let trace: EvalTraceSummary = {
    modelCalls: 0,
    toolNames: [],
    approvalRequested: 0,
    approvalResolved: 0,
    approvalAllowed: 0,
    approvalDenied: 0,
  };
  let usage: EvalUsageSummary = { calls: 0, inputTokens: 0, outputTokens: 0 };
  let tempRoot: string | undefined;
  let storage: Storage | undefined;
  try {
    tempRoot = mkdtempSync(path.join(tmpdir(), 'cra2-eval-'));
    const dataDir = path.join(tempRoot, 'data');
    const workspaceRoot = path.join(tempRoot, 'workspace');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(workspaceRoot, { recursive: true });
    writeFixtureFiles(workspaceRoot, definition);
    storage = createStorage({
      dataDir,
      ...(options.clock !== undefined ? { clock: options.clock } : {}),
    });
    const controller = new AbortController();
    let timedOut = false;
    const timeoutMs = Math.max(1, Math.floor(options.timeoutMs ?? DEFAULT_EVAL_CASE_TIMEOUT_MS));
    const timer = setTimeout(() => {
      timedOut = true;
      controller.abort();
    }, timeoutMs);
    timer.unref?.();
    try {
      const outcome =
        definition.kind === 'review'
          ? await runReviewCase(definition, storage, workspaceRoot, dataDir, controller.signal)
          : await runAgentCase(definition, storage, workspaceRoot, dataDir, controller.signal);
      if (timedOut) {
        throw new Error(`用例执行超时（超过 ${String(timeoutMs)} ms）`);
      }
      checks.push(...outcome.checks);
      trace = outcome.trace;
      usage = outcome.usage;
    } catch (error) {
      errorMessage = timedOut
        ? `用例执行超时（超过 ${String(timeoutMs)} ms）`
        : error instanceof Error
          ? error.message
          : String(error);
    } finally {
      clearTimeout(timer);
    }
  } catch (error) {
    errorMessage = error instanceof Error ? error.message : String(error);
  } finally {
    try {
      storage?.close();
    } catch {
      // Ignore close failures during fixture cleanup.
    }
    if (tempRoot !== undefined) {
      try {
        rmSync(tempRoot, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        // Temp cleanup is best effort.
      }
    }
  }
  const durationMs = Math.max(0, Math.round(performance.now() - started));
  evaluateCostChecks(checks, definition.expect.cost ?? {}, usage, durationMs);
  const passed =
    errorMessage === undefined && checks.length > 0 && checks.every((check) => check.passed);
  return {
    id: definition.id,
    title: definition.title,
    kind: definition.kind,
    status: passed ? 'pass' : 'fail',
    checks,
    trace,
    usage,
    durationMs,
    ...(errorMessage !== undefined ? { error: errorMessage } : {}),
  };
}

function aggregateUsage(cases: readonly EvalCaseReport[]): EvalUsageSummary {
  let calls = 0;
  let inputTokens = 0;
  let outputTokens = 0;
  let reasoningTokens = 0;
  let hasReasoning = false;
  let cachedTokens = 0;
  let cachedInputTokens = 0;
  let cachedKnownCases = 0;
  for (const item of cases) {
    calls += item.usage.calls;
    inputTokens += item.usage.inputTokens;
    outputTokens += item.usage.outputTokens;
    if (item.usage.cachedTokens !== undefined) {
      cachedKnownCases += 1;
      cachedTokens += item.usage.cachedTokens;
      cachedInputTokens += cachedInputWeight(item.usage);
    }
    if (item.usage.reasoningTokens !== undefined) {
      hasReasoning = true;
      reasoningTokens += item.usage.reasoningTokens;
    }
  }
  const cachedUnknownCases = cases.length - cachedKnownCases;
  return {
    calls,
    inputTokens,
    outputTokens,
    ...(cachedKnownCases > 0
      ? {
          cachedTokens,
          cachedInputTokens,
          ...(cachedInputTokens > 0
            ? { cacheHitRate: Math.min(1, cachedTokens / cachedInputTokens) }
            : {}),
        }
      : {}),
    ...(cachedUnknownCases > 0 ? { cachedUnknownCases } : {}),
    ...(hasReasoning ? { reasoningTokens } : {}),
  };
}

/** Runs a list of fixtures sequentially and assembles the eval report. */
export async function runEvalCases(
  definitions: readonly EvalCaseDefinition[],
  options: { clock?: () => Date; timeoutMs?: number } = {},
): Promise<EvalReport> {
  const started = performance.now();
  const cases: EvalCaseReport[] = [];
  for (const definition of definitions) {
    cases.push(await runEvalCase(definition, options));
  }
  const passed = cases.filter((item) => item.status === 'pass').length;
  return {
    version: 1,
    generatedAt: (options.clock ?? (() => new Date()))().toISOString(),
    total: cases.length,
    passed,
    failed: cases.length - passed,
    durationMs: Math.max(0, Math.round(performance.now() - started)),
    totals: aggregateUsage(cases),
    cases,
  };
}
