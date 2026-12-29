import path from 'node:path';
import type { PermissionMode } from '@cra2/protocol';

export interface EvalUsageInput {
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  reasoningTokens?: number;
}

export interface EvalScriptToolCall {
  id?: string;
  name: string;
  arguments: string | Record<string, unknown>;
}

export interface EvalScriptStep {
  content?: string;
  reasoning?: string;
  toolCalls?: EvalScriptToolCall[];
  usage?: EvalUsageInput | null;
  finishReason?: string;
  error?: string;
  delayMs?: number;
}

export interface EvalFindingExpectation {
  severity?: '严重' | '一般' | '建议';
  locationPrefix?: string;
  issueMatches?: string;
  suggestionMatches?: string;
  minCount?: number;
}

export interface EvalFileReviewExpectation {
  file: string;
  minFindings?: number;
  findings?: EvalFindingExpectation[];
}

export interface EvalReviewExpectations {
  summaryMatches?: string;
  minFiles?: number;
  files?: EvalFileReviewExpectation[];
}

export interface EvalAgentExpectations {
  finishReason?: 'stop' | 'max_rounds' | 'cancelled' | 'error';
  textMatches?: string;
  textNotMatches?: string;
  fileChanges?: Array<{
    path: string;
    exists: boolean;
    contains?: string;
    notContains?: string;
  }>;
}

export interface EvalContractExpectations {
  reviewResultSchema?: boolean;
  durableEventsValid?: boolean;
  toolEventsPaired?: boolean;
}

export interface EvalCallContainsExpectation {
  call: number;
  role?: 'system' | 'user' | 'assistant' | 'tool';
  contains: string;
}

export interface EvalTraceExpectations {
  maxModelCalls?: number;
  minModelCalls?: number;
  requiredTools?: string[];
  allowedTools?: string[];
  forbiddenTools?: string[];
  approvalRequested?: number;
  approvalResolved?: number;
  approvalAllowed?: number;
  approvalDenied?: number;
  maxToolErrors?: number;
  toolResultContains?: Array<{ tool?: string; contains: string }>;
  uniqueToolCalls?: boolean;
  prefixChangeReason?: string;
  callContains?: EvalCallContainsExpectation[];
  minDistinctSessions?: number;
  finalizeToolLess?: boolean;
}

export interface EvalCostExpectations {
  maxInputTokens?: number;
  maxOutputTokens?: number;
  maxTotalTokens?: number;
  minCachedTokens?: number;
  minCacheHitRate?: number;
  maxDurationMs?: number;
}

export interface EvalCaseDefinition {
  id: string;
  title: string;
  kind: 'review' | 'agent';
  description?: string;
  input: {
    files?: Record<string, string>;
    file?: string;
    content?: string;
    stdin?: string;
    paths?: string[];
  };
  request: {
    format?: 'json' | 'markdown';
    perFile?: boolean;
    allowExec?: boolean;
    permissionMode?: PermissionMode;
    maxRounds?: number;
    task?: string;
    headless?: boolean;
    maxTotalTokens?: number;
    approvalPolicy?: 'allow' | 'deny' | 'none';
  };
  script: EvalScriptStep[];
  expect: {
    exitCode?: number;
    review?: EvalReviewExpectations;
    agent?: EvalAgentExpectations;
    contract?: EvalContractExpectations;
    trace?: EvalTraceExpectations;
    cost?: EvalCostExpectations;
  };
}

export interface EvalCheckResult {
  name: string;
  passed: boolean;
  detail: string;
}

export interface EvalTraceSummary {
  modelCalls: number;
  toolNames: string[];
  approvalRequested: number;
  approvalResolved: number;
  approvalAllowed: number;
  approvalDenied: number;
  finishReason?: string;
  exitCode?: number;
}

export interface EvalUsageSummary {
  calls: number;
  inputTokens: number;
  outputTokens: number;
  cachedTokens?: number;
  cacheHitRate?: number;
  reasoningTokens?: number;
  /** Number of cases in an aggregate whose provider usage omitted cached tokens. */
  cachedUnknownCases?: number;
}

export interface EvalCaseReport {
  id: string;
  title: string;
  kind: 'review' | 'agent';
  status: 'pass' | 'fail';
  checks: EvalCheckResult[];
  trace: EvalTraceSummary;
  usage: EvalUsageSummary;
  durationMs: number;
  error?: string;
}

export interface EvalReport {
  version: 1;
  generatedAt: string;
  total: number;
  passed: number;
  failed: number;
  durationMs: number;
  totals: EvalUsageSummary;
  cases: EvalCaseReport[];
}

const SEVERITIES = new Set(['严重', '一般', '建议']);
const FINISH_REASONS = new Set(['stop', 'max_rounds', 'cancelled', 'error']);
const CALL_ROLES = new Set(['system', 'user', 'assistant', 'tool']);

function fixtureError(file: string, message: string): Error {
  return new Error(`评测用例 ${file} 无效：${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function asRecord(value: unknown, where: string, file: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw fixtureError(file, `${where} 必须是对象`);
  }
  return value;
}

function rejectUnknownKeys(
  value: Record<string, unknown>,
  allowed: readonly string[],
  where: string,
  file: string,
): void {
  const allowedSet = new Set(allowed);
  for (const key of Object.keys(value)) {
    if (!allowedSet.has(key)) {
      throw fixtureError(file, `${where} 包含未知字段 "${key}"（允许：${allowed.join(', ')}）`);
    }
  }
}

function requireString(
  value: unknown,
  where: string,
  file: string,
  nonEmpty = true,
): string {
  if (typeof value !== 'string' || (nonEmpty && value.trim() === '')) {
    throw fixtureError(file, `${where} 必须是${nonEmpty ? '非空' : ''}字符串`);
  }
  return value;
}

function optionalString(
  value: unknown,
  where: string,
  file: string,
  nonEmpty = false,
): void {
  if (value === undefined) {
    return;
  }
  requireString(value, where, file, nonEmpty);
}

function requireBoolean(value: unknown, where: string, file: string): void {
  if (typeof value !== 'boolean') {
    throw fixtureError(file, `${where} 必须是布尔值`);
  }
}

function optionalBoolean(value: unknown, where: string, file: string): void {
  if (value !== undefined) {
    requireBoolean(value, where, file);
  }
}

function optionalInt(
  value: unknown,
  where: string,
  file: string,
  options: { min?: number; max?: number } = {},
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isInteger(value)) {
    throw fixtureError(file, `${where} 必须是整数`);
  }
  if (options.min !== undefined && value < options.min) {
    throw fixtureError(file, `${where} 必须 >= ${String(options.min)}`);
  }
  if (options.max !== undefined && value > options.max) {
    throw fixtureError(file, `${where} 必须 <= ${String(options.max)}`);
  }
}

function optionalNumber(
  value: unknown,
  where: string,
  file: string,
  options: { min?: number; max?: number; exclusiveMin?: boolean } = {},
): void {
  if (value === undefined) {
    return;
  }
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw fixtureError(file, `${where} 必须是有限数字`);
  }
  if (options.min !== undefined) {
    if (options.exclusiveMin === true ? value <= options.min : value < options.min) {
      throw fixtureError(
        file,
        `${where} 必须 ${options.exclusiveMin === true ? '>' : '>='} ${String(options.min)}`,
      );
    }
  }
  if (options.max !== undefined && value > options.max) {
    throw fixtureError(file, `${where} 必须 <= ${String(options.max)}`);
  }
}

function requireEnum(
  value: unknown,
  enumValues: readonly string[],
  where: string,
  file: string,
): void {
  if (typeof value !== 'string' || !enumValues.includes(value)) {
    throw fixtureError(file, `${where} 必须是 ${enumValues.join(' | ')}`);
  }
}

function optionalEnum(
  value: unknown,
  enumValues: readonly string[],
  where: string,
  file: string,
): void {
  if (value !== undefined) {
    requireEnum(value, enumValues, where, file);
  }
}

function optionalStringArray(
  value: unknown,
  where: string,
  file: string,
  options: { nonEmptyItems?: boolean } = {},
): void {
  if (value === undefined) {
    return;
  }
  if (!Array.isArray(value)) {
    throw fixtureError(file, `${where} 必须是字符串数组`);
  }
  value.forEach((item, index) => {
    if (typeof item !== 'string' || (options.nonEmptyItems === true && item.trim() === '')) {
      throw fixtureError(file, `${where}[${String(index)}] 必须是字符串`);
    }
  });
}

function validateRegex(pattern: unknown, where: string, file: string): void {
  if (pattern === undefined) {
    return;
  }
  const text = requireString(pattern, where, file, false);
  try {
    new RegExp(text, 'u');
  } catch {
    throw fixtureError(file, `${where} 不是有效的正则表达式：${text}`);
  }
}

function validateRelativePath(value: unknown, where: string, file: string, allowDot = false): void {
  const raw = requireString(value, where, file);
  if (raw.includes('\0')) {
    throw fixtureError(file, `${where} 包含空字符`);
  }
  if (path.posix.isAbsolute(raw) || /^[A-Za-z]:/.test(raw) || raw.startsWith('\\')) {
    throw fixtureError(file, `${where} 必须是相对路径（禁止绝对路径）：${raw}`);
  }
  const segments = raw.split(/[\\/]/);
  if (segments.includes('..')) {
    throw fixtureError(file, `${where} 不得包含 ".." 路径段：${raw}`);
  }
  if (!allowDot && (raw === '.' || segments.some((segment) => segment === ''))) {
    throw fixtureError(file, `${where} 不是有效的相对路径：${raw}`);
  }
}

function validateInput(raw: Record<string, unknown>, kind: 'review' | 'agent', file: string): void {
  const allowed =
    kind === 'review' ? ['files', 'file', 'content', 'stdin', 'paths'] : ['files'];
  rejectUnknownKeys(raw, allowed, 'input', file);
  if (raw.files !== undefined) {
    const files = asRecord(raw.files, 'input.files', file);
    for (const [name, content] of Object.entries(files)) {
      validateRelativePath(name, `input.files 键 "${name}"`, file);
      if (typeof content !== 'string') {
        throw fixtureError(file, `input.files["${name}"] 必须是字符串`);
      }
    }
  }
  if (kind === 'review') {
    optionalString(raw.file, 'input.file', file, true);
    if (raw.file !== undefined) {
      validateRelativePath(raw.file, 'input.file', file);
    }
    optionalString(raw.content, 'input.content', file, false);
    optionalString(raw.stdin, 'input.stdin', file, false);
    if (raw.paths !== undefined) {
      if (!Array.isArray(raw.paths)) {
        throw fixtureError(file, 'input.paths 必须是字符串数组');
      }
      raw.paths.forEach((item, index) => {
        validateRelativePath(item, `input.paths[${String(index)}]`, file, true);
      });
    }
    if (raw.stdin !== undefined) {
      if (raw.paths !== undefined || raw.file !== undefined) {
        throw fixtureError(file, 'input.stdin 不能与 input.paths/input.file 同时使用');
      }
    } else if (raw.paths === undefined && raw.file === undefined) {
      throw fixtureError(file, 'review 用例需要 input.stdin、input.file 或 input.paths 之一');
    }
    if (raw.paths !== undefined && raw.file !== undefined) {
      throw fixtureError(file, 'input.paths 与 input.file 不能同时使用');
    }
  }
}

function validateRequest(raw: Record<string, unknown>, kind: 'review' | 'agent', file: string): void {
  if (kind === 'review') {
    rejectUnknownKeys(
      raw,
      ['format', 'perFile', 'allowExec', 'permissionMode', 'maxRounds'],
      'request',
      file,
    );
    optionalEnum(raw.format, ['json', 'markdown'], 'request.format', file);
    optionalBoolean(raw.perFile, 'request.perFile', file);
    optionalBoolean(raw.allowExec, 'request.allowExec', file);
    optionalEnum(raw.permissionMode, ['ask', 'auto', 'full'], 'request.permissionMode', file);
    optionalInt(raw.maxRounds, 'request.maxRounds', file, { min: 1, max: 50 });
    return;
  }
  rejectUnknownKeys(
    raw,
    ['task', 'permissionMode', 'maxRounds', 'headless', 'maxTotalTokens', 'approvalPolicy'],
    'request',
    file,
  );
  requireString(raw.task, 'request.task', file);
  optionalEnum(raw.permissionMode, ['ask', 'auto', 'full'], 'request.permissionMode', file);
  optionalInt(raw.maxRounds, 'request.maxRounds', file, { min: 1, max: 50 });
  optionalBoolean(raw.headless, 'request.headless', file);
  optionalInt(raw.maxTotalTokens, 'request.maxTotalTokens', file, { min: 1 });
  optionalEnum(raw.approvalPolicy, ['allow', 'deny', 'none'], 'request.approvalPolicy', file);
  if (
    raw.permissionMode === 'ask' &&
    raw.headless !== true &&
    raw.approvalPolicy === 'none'
  ) {
    throw fixtureError(
      file,
      '非 headless 的 ask 模式不能设置 request.approvalPolicy="none"（会等待审批直到超时）',
    );
  }
}

function validateUsage(raw: unknown, where: string, file: string): void {
  if (raw === null) {
    return;
  }
  const usage = asRecord(raw, where, file);
  rejectUnknownKeys(
    usage,
    ['inputTokens', 'outputTokens', 'cachedTokens', 'reasoningTokens'],
    where,
    file,
  );
  optionalInt(usage.inputTokens, `${where}.inputTokens`, file, { min: 0 });
  optionalInt(usage.outputTokens, `${where}.outputTokens`, file, { min: 0 });
  optionalInt(usage.cachedTokens, `${where}.cachedTokens`, file, { min: 0 });
  optionalInt(usage.reasoningTokens, `${where}.reasoningTokens`, file, { min: 0 });
  if (typeof usage.inputTokens !== 'number' || typeof usage.outputTokens !== 'number') {
    throw fixtureError(file, `${where} 需要整数 inputTokens 与 outputTokens`);
  }
}

function validateScript(raw: unknown, file: string): void {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw fixtureError(file, 'script 必须是非空数组');
  }
  raw.forEach((item, index) => {
    const where = `script[${String(index)}]`;
    const step = asRecord(item, where, file);
    rejectUnknownKeys(
      step,
      ['content', 'reasoning', 'toolCalls', 'usage', 'finishReason', 'error', 'delayMs'],
      where,
      file,
    );
    optionalString(step.content, `${where}.content`, file, false);
    optionalString(step.reasoning, `${where}.reasoning`, file, false);
    optionalString(step.finishReason, `${where}.finishReason`, file, true);
    optionalString(step.error, `${where}.error`, file, true);
    optionalNumber(step.delayMs, `${where}.delayMs`, file, { min: 0 });
    if (step.toolCalls !== undefined) {
      if (!Array.isArray(step.toolCalls)) {
        throw fixtureError(file, `${where}.toolCalls 必须是数组`);
      }
      step.toolCalls.forEach((callItem, callIndex) => {
        const callWhere = `${where}.toolCalls[${String(callIndex)}]`;
        const call = asRecord(callItem, callWhere, file);
        rejectUnknownKeys(call, ['id', 'name', 'arguments'], callWhere, file);
        optionalString(call.id, `${callWhere}.id`, file, true);
        requireString(call.name, `${callWhere}.name`, file);
        if (typeof call.arguments !== 'string' && !isRecord(call.arguments)) {
          throw fixtureError(file, `${callWhere}.arguments 必须是对象或 JSON 字符串`);
        }
      });
    }
    if (step.usage !== undefined) {
      validateUsage(step.usage, `${where}.usage`, file);
    }
    if (
      step.content === undefined &&
      step.toolCalls === undefined &&
      step.error === undefined &&
      step.reasoning === undefined
    ) {
      throw fixtureError(file, `${where} 需要 content、toolCalls、reasoning 或 error 之一`);
    }
  });
}

function validateReviewExpectations(raw: Record<string, unknown>, file: string): void {
  rejectUnknownKeys(raw, ['summaryMatches', 'minFiles', 'files'], 'expect.review', file);
  validateRegex(raw.summaryMatches, 'expect.review.summaryMatches', file);
  optionalInt(raw.minFiles, 'expect.review.minFiles', file, { min: 0 });
  if (raw.files !== undefined) {
    if (!Array.isArray(raw.files)) {
      throw fixtureError(file, 'expect.review.files 必须是数组');
    }
    raw.files.forEach((fileItem, fileIndex) => {
      const where = `expect.review.files[${String(fileIndex)}]`;
      const spec = asRecord(fileItem, where, file);
      rejectUnknownKeys(spec, ['file', 'minFindings', 'findings'], where, file);
      requireString(spec.file, `${where}.file`, file);
      optionalInt(spec.minFindings, `${where}.minFindings`, file, { min: 0 });
      if (spec.findings !== undefined) {
        if (!Array.isArray(spec.findings)) {
          throw fixtureError(file, `${where}.findings 必须是数组`);
        }
        spec.findings.forEach((findingItem, findingIndex) => {
          const findingWhere = `${where}.findings[${String(findingIndex)}]`;
          const finding = asRecord(findingItem, findingWhere, file);
          rejectUnknownKeys(
            finding,
            ['severity', 'locationPrefix', 'issueMatches', 'suggestionMatches', 'minCount'],
            findingWhere,
            file,
          );
          if (finding.severity !== undefined) {
            requireEnum(finding.severity, [...SEVERITIES], `${findingWhere}.severity`, file);
          }
          optionalString(finding.locationPrefix, `${findingWhere}.locationPrefix`, file, true);
          validateRegex(finding.issueMatches, `${findingWhere}.issueMatches`, file);
          validateRegex(finding.suggestionMatches, `${findingWhere}.suggestionMatches`, file);
          optionalInt(finding.minCount, `${findingWhere}.minCount`, file, { min: 1 });
        });
      }
    });
  }
}

function validateAgentExpectations(raw: Record<string, unknown>, file: string): void {
  rejectUnknownKeys(
    raw,
    ['finishReason', 'textMatches', 'textNotMatches', 'fileChanges'],
    'expect.agent',
    file,
  );
  optionalEnum(raw.finishReason, [...FINISH_REASONS], 'expect.agent.finishReason', file);
  validateRegex(raw.textMatches, 'expect.agent.textMatches', file);
  validateRegex(raw.textNotMatches, 'expect.agent.textNotMatches', file);
  if (raw.fileChanges !== undefined) {
    if (!Array.isArray(raw.fileChanges)) {
      throw fixtureError(file, 'expect.agent.fileChanges 必须是数组');
    }
    raw.fileChanges.forEach((changeItem, index) => {
      const where = `expect.agent.fileChanges[${String(index)}]`;
      const change = asRecord(changeItem, where, file);
      rejectUnknownKeys(change, ['path', 'exists', 'contains', 'notContains'], where, file);
      validateRelativePath(change.path, `${where}.path`, file);
      requireBoolean(change.exists, `${where}.exists`, file);
      optionalString(change.contains, `${where}.contains`, file, false);
      optionalString(change.notContains, `${where}.notContains`, file, false);
    });
  }
}

function validateContractExpectations(raw: Record<string, unknown>, file: string): void {
  rejectUnknownKeys(
    raw,
    ['reviewResultSchema', 'durableEventsValid', 'toolEventsPaired'],
    'expect.contract',
    file,
  );
  optionalBoolean(raw.reviewResultSchema, 'expect.contract.reviewResultSchema', file);
  optionalBoolean(raw.durableEventsValid, 'expect.contract.durableEventsValid', file);
  optionalBoolean(raw.toolEventsPaired, 'expect.contract.toolEventsPaired', file);
}

function validateTraceExpectations(raw: Record<string, unknown>, file: string): void {
  rejectUnknownKeys(
    raw,
    [
      'maxModelCalls',
      'minModelCalls',
      'requiredTools',
      'allowedTools',
      'forbiddenTools',
      'approvalRequested',
      'approvalResolved',
      'approvalAllowed',
      'approvalDenied',
      'maxToolErrors',
      'toolResultContains',
      'uniqueToolCalls',
      'prefixChangeReason',
      'callContains',
      'minDistinctSessions',
      'finalizeToolLess',
    ],
    'expect.trace',
    file,
  );
  optionalInt(raw.maxModelCalls, 'expect.trace.maxModelCalls', file, { min: 0 });
  optionalInt(raw.minModelCalls, 'expect.trace.minModelCalls', file, { min: 0 });
  optionalStringArray(raw.requiredTools, 'expect.trace.requiredTools', file, { nonEmptyItems: true });
  optionalStringArray(raw.allowedTools, 'expect.trace.allowedTools', file, { nonEmptyItems: true });
  optionalStringArray(raw.forbiddenTools, 'expect.trace.forbiddenTools', file, { nonEmptyItems: true });
  optionalInt(raw.approvalRequested, 'expect.trace.approvalRequested', file, { min: 0 });
  optionalInt(raw.approvalResolved, 'expect.trace.approvalResolved', file, { min: 0 });
  optionalInt(raw.approvalAllowed, 'expect.trace.approvalAllowed', file, { min: 0 });
  optionalInt(raw.approvalDenied, 'expect.trace.approvalDenied', file, { min: 0 });
  optionalInt(raw.maxToolErrors, 'expect.trace.maxToolErrors', file, { min: 0 });
  optionalBoolean(raw.uniqueToolCalls, 'expect.trace.uniqueToolCalls', file);
  optionalString(raw.prefixChangeReason, 'expect.trace.prefixChangeReason', file, true);
  optionalInt(raw.minDistinctSessions, 'expect.trace.minDistinctSessions', file, { min: 1 });
  optionalBoolean(raw.finalizeToolLess, 'expect.trace.finalizeToolLess', file);
  if (raw.toolResultContains !== undefined) {
    if (!Array.isArray(raw.toolResultContains)) {
      throw fixtureError(file, 'expect.trace.toolResultContains 必须是数组');
    }
    raw.toolResultContains.forEach((item, index) => {
      const where = `expect.trace.toolResultContains[${String(index)}]`;
      const spec = asRecord(item, where, file);
      rejectUnknownKeys(spec, ['tool', 'contains'], where, file);
      optionalString(spec.tool, `${where}.tool`, file, true);
      requireString(spec.contains, `${where}.contains`, file);
    });
  }
  if (raw.callContains !== undefined) {
    if (!Array.isArray(raw.callContains)) {
      throw fixtureError(file, 'expect.trace.callContains 必须是数组');
    }
    raw.callContains.forEach((item, index) => {
      const where = `expect.trace.callContains[${String(index)}]`;
      const spec = asRecord(item, where, file);
      rejectUnknownKeys(spec, ['call', 'role', 'contains'], where, file);
      optionalInt(spec.call, `${where}.call`, file, { min: 1 });
      if (typeof spec.call !== 'number') {
        throw fixtureError(file, `${where}.call 是必填正整数`);
      }
      if (spec.role !== undefined) {
        requireEnum(spec.role, [...CALL_ROLES], `${where}.role`, file);
      }
      requireString(spec.contains, `${where}.contains`, file);
    });
  }
}

function validateCostExpectations(raw: Record<string, unknown>, file: string): void {
  rejectUnknownKeys(
    raw,
    [
      'maxInputTokens',
      'maxOutputTokens',
      'maxTotalTokens',
      'minCachedTokens',
      'minCacheHitRate',
      'maxDurationMs',
    ],
    'expect.cost',
    file,
  );
  optionalNumber(raw.maxInputTokens, 'expect.cost.maxInputTokens', file, { min: 0 });
  optionalNumber(raw.maxOutputTokens, 'expect.cost.maxOutputTokens', file, { min: 0 });
  optionalNumber(raw.maxTotalTokens, 'expect.cost.maxTotalTokens', file, { min: 0 });
  optionalNumber(raw.minCachedTokens, 'expect.cost.minCachedTokens', file, { min: 0 });
  optionalNumber(raw.minCacheHitRate, 'expect.cost.minCacheHitRate', file, { min: 0, max: 1 });
  optionalNumber(raw.maxDurationMs, 'expect.cost.maxDurationMs', file, {
    min: 0,
    exclusiveMin: true,
  });
}

/** Parses and strictly validates one eval fixture JSON document. */
export function parseEvalCase(raw: unknown, file: string): EvalCaseDefinition {
  const root = asRecord(raw, '顶层', file);
  rejectUnknownKeys(
    root,
    ['id', 'title', 'kind', 'description', 'input', 'request', 'script', 'expect'],
    '顶层',
    file,
  );
  requireString(root.id, 'id', file);
  requireString(root.title, 'title', file);
  if (root.kind !== 'review' && root.kind !== 'agent') {
    throw fixtureError(file, 'kind 必须是 "review" 或 "agent"');
  }
  const kind = root.kind;
  optionalString(root.description, 'description', file, false);
  const input = asRecord(root.input, 'input', file);
  validateInput(input, kind, file);
  const request = asRecord(root.request, 'request', file);
  validateRequest(request, kind, file);
  validateScript(root.script, file);
  const expect = asRecord(root.expect, 'expect', file);
  rejectUnknownKeys(expect, ['exitCode', 'review', 'agent', 'contract', 'trace', 'cost'], 'expect', file);
  if (expect.exitCode !== undefined) {
    if (kind !== 'review') {
      throw fixtureError(file, 'expect.exitCode 仅适用于 review 用例');
    }
    optionalInt(expect.exitCode, 'expect.exitCode', file, { min: 0, max: 255 });
  }
  if (expect.review !== undefined) {
    if (kind !== 'review') {
      throw fixtureError(file, 'expect.review 仅适用于 review 用例');
    }
    validateReviewExpectations(asRecord(expect.review, 'expect.review', file), file);
  }
  if (expect.agent !== undefined) {
    if (kind !== 'agent') {
      throw fixtureError(file, 'expect.agent 仅适用于 agent 用例');
    }
    validateAgentExpectations(asRecord(expect.agent, 'expect.agent', file), file);
  }
  if (expect.contract !== undefined) {
    validateContractExpectations(asRecord(expect.contract, 'expect.contract', file), file);
  }
  if (expect.trace !== undefined) {
    validateTraceExpectations(asRecord(expect.trace, 'expect.trace', file), file);
  }
  if (expect.cost !== undefined) {
    validateCostExpectations(asRecord(expect.cost, 'expect.cost', file), file);
  }
  return root as unknown as EvalCaseDefinition;
}
