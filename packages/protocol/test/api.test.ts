import { describe, expect, it } from 'vitest';
import {
  ApprovalDecisionRequestSchema,
  AuthSessionRequestSchema,
  ConfigTestRequestSchema,
  ErrorEnvelopeSchema,
  MemoryCreateRequestSchema,
  MemoryPatchRequestSchema,
  ProviderModelsRequestSchema,
  ProviderModelsResponseSchema,
  ReviewCreateRequestSchema,
  SendMessageRequestSchema,
  SessionPatchRequestSchema,
  WorkspaceCreateRequestSchema,
} from '../src/index.js';

describe('api schemas', () => {
  it('validates the error envelope', () => {
    const parsed = ErrorEnvelopeSchema.parse({
      error: { code: 'not_found', message: '会话不存在', details: { id: 'x' } },
    });
    expect(parsed.error.code).toBe('not_found');
    expect(ErrorEnvelopeSchema.safeParse({ error: { code: 'x' } }).success).toBe(false);
  });

  it('validates auth and workspace requests strictly', () => {
    expect(AuthSessionRequestSchema.parse({ token: 'abc' }).token).toBe('abc');
    expect(AuthSessionRequestSchema.safeParse({ token: 'abc', extra: 1 }).success).toBe(false);
    expect(WorkspaceCreateRequestSchema.parse({ path: '  C:/repo  ' }).path).toBe('C:/repo');
    expect(WorkspaceCreateRequestSchema.safeParse({ path: '   ' }).success).toBe(false);
  });

  it('requires at least one field for session patches', () => {
    expect(SessionPatchRequestSchema.safeParse({}).success).toBe(false);
    expect(SessionPatchRequestSchema.parse({ modelRef: 'DeepSeek/deepseek-flash' }).modelRef).toBe(
      'DeepSeek/deepseek-flash',
    );
    expect(SessionPatchRequestSchema.safeParse({ permissionMode: 'invalid' }).success).toBe(false);
  });

  it('validates send-message and approval decision payloads', () => {
    expect(SendMessageRequestSchema.parse({ text: 'hi' }).text).toBe('hi');
    expect(SendMessageRequestSchema.safeParse({ text: '' }).success).toBe(false);
    expect(ApprovalDecisionRequestSchema.parse({ allow: true, scope: 'once' }).scope).toBe('once');
    expect(ApprovalDecisionRequestSchema.safeParse({ allow: true, scope: 'forever' }).success).toBe(false);
    expect(ApprovalDecisionRequestSchema.safeParse({ allow: false, scope: 'once', reason: ' ' }).success).toBe(
      false,
    );
  });

  it('validates config test options', () => {
    expect(ConfigTestRequestSchema.parse({}).modelRef).toBeUndefined();
    expect(ConfigTestRequestSchema.parse({ modelRef: 'DeepSeek/deepseek-flash' }).modelRef).toBe(
      'DeepSeek/deepseek-flash',
    );
    expect(ConfigTestRequestSchema.safeParse({ unknown: true }).success).toBe(false);
  });

  it('validates provider model directory requests and responses', () => {
    expect(ProviderModelsRequestSchema.parse({ provider: ' DeepSeek ' }).provider).toBe('DeepSeek');
    expect(
      ProviderModelsRequestSchema.parse({ modelRef: 'DeepSeek/deepseek-flash' }).modelRef,
    ).toBe('DeepSeek/deepseek-flash');
    expect(ProviderModelsRequestSchema.safeParse({}).success).toBe(false);
    expect(ProviderModelsRequestSchema.safeParse({ provider: 'a/b' }).success).toBe(false);
    expect(ProviderModelsRequestSchema.safeParse({ provider: '   ' }).success).toBe(false);
    expect(ProviderModelsRequestSchema.safeParse({ modelRef: 'no-slash' }).success).toBe(false);
    expect(ProviderModelsRequestSchema.safeParse({ modelRef: 'P/' }).success).toBe(false);
    expect(ProviderModelsRequestSchema.safeParse({ provider: 'DeepSeek', extra: 1 }).success).toBe(
      false,
    );
    expect(
      ProviderModelsRequestSchema.safeParse({
        provider: 'DeepSeek',
        modelRef: 'DeepSeek/deepseek-flash',
      }).success,
    ).toBe(false);

    const response = ProviderModelsResponseSchema.parse({
      provider: 'DeepSeek',
      models: ['deepseek-flash', 'deepseek-v4-pro'],
    });
    expect(response.models).toHaveLength(2);
    expect(ProviderModelsResponseSchema.safeParse({ provider: 'DeepSeek', models: [''] }).success).toBe(
      false,
    );
    expect(ProviderModelsResponseSchema.safeParse({ provider: 'DeepSeek' }).success).toBe(false);
  });

  it('rejects conflicting review inputs', () => {
    expect(ReviewCreateRequestSchema.parse({ workspaceId: 'w1' }).workspaceId).toBe('w1');
    expect(
      ReviewCreateRequestSchema.safeParse({ workspaceId: 'w1', paths: ['a.ts'], stdin: 'x' }).success,
    ).toBe(false);
    expect(ReviewCreateRequestSchema.safeParse({ paths: ['a.ts'], perFile: true }).success).toBe(true);
  });

  it('validates memory create and patch payloads', () => {
    const created = MemoryCreateRequestSchema.parse({
      scope: 'user',
      kind: 'semantic',
      content: '使用 pnpm',
      evidence: ['user'],
      projectId: 'p1',
    });
    expect(created.scope).toBe('user');
    expect(
      MemoryCreateRequestSchema.safeParse({ scope: 'user', kind: 'semantic', content: 'x', evidence: [] })
        .success,
    ).toBe(false);
    expect(MemoryPatchRequestSchema.safeParse({}).success).toBe(false);
    expect(MemoryPatchRequestSchema.safeParse({ quarantined: false }).success).toBe(true);
    expect(MemoryPatchRequestSchema.safeParse({ validUntil: null }).success).toBe(true);
  });
});
