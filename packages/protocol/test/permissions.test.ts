import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionSchema,
  ApprovalSchema,
  PermissionModeSchema,
  PermissionRuleSchema,
  RiskLevelSchema,
} from '../src/index.js';

const approval = {
  id: 'appr_1',
  sessionId: 'sess_1',
  runId: 'run_1',
  toolCallId: 'call_1',
  tool: 'run_command',
  args: { command: 'rm -rf build' },
  purpose: '清理构建产物',
  command: 'rm -rf build',
  preview: { kind: 'json', content: '{}' },
  risk: { level: 'high', reasons: ['递归删除'] },
  status: 'pending',
  createdAt: '2026-12-29T10:00:00.000Z',
  timeoutMs: 600_000,
};

describe('permission schemas', () => {
  it('accepts the three permission modes and four risk levels', () => {
    for (const mode of ['ask', 'auto', 'full']) {
      expect(PermissionModeSchema.safeParse(mode).success).toBe(true);
    }
    for (const level of ['low', 'medium', 'high', 'forbidden']) {
      expect(RiskLevelSchema.safeParse(level).success).toBe(true);
    }
    expect(PermissionModeSchema.safeParse('never').success).toBe(false);
    expect(RiskLevelSchema.safeParse('critical').success).toBe(false);
  });

  it('parses a pending approval and a resolved approval', () => {
    expect(ApprovalSchema.parse(approval).status).toBe('pending');
    const resolved = ApprovalSchema.parse({
      ...approval,
      status: 'approved',
      resolvedAt: '2026-12-29T10:01:00.000Z',
      decision: { allow: true, scope: 'once', decidedBy: 'user' },
    });
    expect(resolved.decision?.allow).toBe(true);
  });

  it('accepts low-risk approvals and rejects invalid risk/status/decision', () => {
    expect(ApprovalSchema.safeParse({ ...approval, risk: { level: 'low', reasons: ['普通写操作确认'] } }).success).toBe(true);
    expect(ApprovalSchema.safeParse({ ...approval, risk: { level: 'high', reasons: [] } }).success).toBe(false);
    expect(ApprovalSchema.safeParse({ ...approval, status: 'unknown' }).success).toBe(false);
    expect(ApprovalSchema.safeParse({ ...approval, timeoutMs: 0 }).success).toBe(false);
    expect(
      ApprovalDecisionSchema.safeParse({ allow: true, scope: 'forever', decidedBy: 'user' }).success,
    ).toBe(false);
  });

  it('requires an approval decision reason option and valid decidedBy', () => {
    expect(
      ApprovalDecisionSchema.parse({ allow: false, scope: 'once', reason: '不安全', decidedBy: 'user' }).reason,
    ).toBe('不安全');
    expect(
      ApprovalDecisionSchema.safeParse({ allow: true, scope: 'session_pattern', decidedBy: 'robot' }).success,
    ).toBe(false);
  });

  it('accepts permission rules with at least one matcher', () => {
    expect(
      PermissionRuleSchema.safeParse({ tools: ['run_command'], effect: 'allow', scope: 'session' }).success,
    ).toBe(true);
    expect(
      PermissionRuleSchema.safeParse({ commandPattern: 'pnpm test*', effect: 'ask', scope: 'workspace' }).success,
    ).toBe(true);
    expect(PermissionRuleSchema.safeParse({ effect: 'deny', scope: 'global' }).success).toBe(false);
    expect(
      PermissionRuleSchema.safeParse({ tools: [], effect: 'deny', scope: 'global' }).success,
    ).toBe(false);
  });

  it('accepts explicit outside-workspace and credential rule flags', () => {
    expect(
      PermissionRuleSchema.safeParse({ outsideWorkspace: true, effect: 'allow', scope: 'session' }).success,
    ).toBe(true);
    expect(
      PermissionRuleSchema.safeParse({ credential: true, tools: ['read_file'], effect: 'allow', scope: 'session' })
        .success,
    ).toBe(true);
    expect(
      PermissionRuleSchema.safeParse({ outsideWorkspace: false, effect: 'allow', scope: 'session' }).success,
    ).toBe(false);
  });
});
