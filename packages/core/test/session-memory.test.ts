import { describe, expect, it } from 'vitest';
import {
  createContextManager,
  createMemoryService,
  createSessionMemoryExtractor,
  createSessionService,
  createStorage,
} from '../src/index.js';
import { makeWorkspace, ScriptedChatModel } from './helpers.js';

function setup(options: {
  responses: ConstructorParameters<typeof ScriptedChatModel>[0];
  enabled?: () => boolean;
  timeoutMs?: number;
}) {
  const ws = makeWorkspace('session-memory');
  const storage = createStorage({ dataDir: ws.dataDir });
  const memory = createMemoryService({
    database: storage.database,
    store: storage.memories,
    appHome: ws.dataDir,
    mirrorEnabled: false,
  });
  const context = createContextManager({
    database: storage.database,
    sessions: storage.sessions,
  });
  const model = new ScriptedChatModel(options.responses);
  const diagnostics: Array<{ sessionId: string; message: string }> = [];
  const extractor = createSessionMemoryExtractor({
    sessions: storage.sessions,
    memory,
    llm: model,
    ...(options.enabled !== undefined ? { enabled: options.enabled } : {}),
    ...(options.timeoutMs !== undefined ? { timeoutMs: options.timeoutMs } : {}),
    onDiagnostic: (info) => diagnostics.push({ sessionId: info.sessionId, message: info.message }),
  });
  const service = createSessionService({
    database: storage.database,
    sessions: storage.sessions,
    snapshots: storage.snapshots,
    context,
    reviews: storage.reviews,
    memoryExtractor: extractor,
    onMemoryExtractionError: (info) =>
      diagnostics.push({ sessionId: info.sessionId, message: `unexpected: ${String(info.error)}` }),
  });
  return { ws, storage, memory, context, model, diagnostics, extractor, service };
}

async function seedSession(
  storage: ReturnType<typeof createStorage>,
  workspaceId = 'ws-proj',
): Promise<{ id: string }> {
  const session = await storage.sessions.createSession({
    workspaceId,
    title: '会话记忆测试',
    modelRef: 'P/m',
    permissionMode: 'auto',
  });
  await storage.sessions.appendMessage({
    sessionId: session.id,
    role: 'user',
    kind: 'user',
    content: '我们项目统一用 pnpm test 跑测试',
    internal: false,
  });
  await storage.sessions.appendMessage({
    sessionId: session.id,
    role: 'assistant',
    kind: 'assistant',
    content: '好的，我会记住这一点',
    internal: false,
  });
  return session;
}

describe('session archive memory extraction', () => {
  it('extracts and auto-commits session_summary memories once when archiving', async () => {
    const env = setup({
      responses: [
        {
          content: JSON.stringify([
            {
              kind: 'semantic',
              scope: 'project',
              key: 'project.test-command',
              content: '项目统一使用 pnpm test 运行测试',
              evidence: ['用户消息：我们项目统一用 pnpm test 跑测试'],
              importance: 0.7,
            },
          ]),
        },
      ],
    });
    try {
      const session = await seedSession(env.storage);
      const archived = await env.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(archived?.memoryExtractedAt).toBeTruthy();
      expect(env.model.calls).toHaveLength(1);
      expect(env.model.calls[0]?.messages[0]?.content).toContain('会话记忆提取器');
      expect(env.model.calls[0]?.messages[1]?.content).toContain('我们项目统一用 pnpm test 跑测试');
      expect(env.model.calls[0]?.options?.tools).toBeUndefined();

      const memories = env.memory.listMemories({ scope: 'project', projectId: 'ws-proj' });
      expect(memories).toHaveLength(1);
      expect(memories[0]).toMatchObject({
        origin: 'assistant',
        status: 'active',
        quarantined: false,
        key: 'project.test-command',
        content: '项目统一使用 pnpm test 运行测试',
        evidence: ['用户消息：我们项目统一用 pnpm test 跑测试'],
      });
      const events = env.memory.listEvents({ memoryId: memories[0]?.id });
      expect(
        events.some((event) => event.action === 'created' && event.actor === 'assistant'),
      ).toBe(true);

      // Repeated archiving, unarchive+rearchive and direct extraction are no-ops.
      await env.service.setArchived(session.id, true);
      await env.service.setArchived(session.id, false);
      await env.service.setArchived(session.id, true);
      expect(env.model.calls).toHaveLength(1);
      const again = await env.extractor.extractFromSession(archived!);
      expect(again).toMatchObject({ status: 'skipped', reason: 'already_extracted' });
      expect(env.memory.listMemories({ scope: 'project', projectId: 'ws-proj' })).toHaveLength(1);
      expect(env.memory.listEvents()).toHaveLength(1);
    } finally {
      env.storage.close();
    }
  });

  it('makes no model call while memory.enabled is false, and extracts once later enabled', async () => {
    let enabled = false;
    const env = setup({ enabled: () => enabled, responses: [{ content: '[]' }] });
    try {
      const session = await seedSession(env.storage);
      const archived = await env.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(archived?.memoryExtractedAt).toBeUndefined();
      expect(env.model.calls).toHaveLength(0);
      expect(env.memory.listMemories({ includeQuarantined: true })).toHaveLength(0);

      enabled = true;
      await env.service.setArchived(session.id, false);
      await env.service.setArchived(session.id, true);
      expect(env.model.calls).toHaveLength(1);
      expect(env.memory.listMemories({ includeQuarantined: true })).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });

  it('keeps archiving successful and reports diagnostics when extraction fails or times out', async () => {
    const env = setup({ responses: [{ error: new Error('llm down') }] });
    try {
      const session = await seedSession(env.storage);
      const archived = await env.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(archived?.memoryExtractedAt).toBeUndefined();
      expect(env.diagnostics.some((item) => item.message.includes('记忆提取模型调用失败'))).toBe(
        true,
      );
      expect(env.memory.listMemories({ includeQuarantined: true })).toHaveLength(0);
    } finally {
      env.storage.close();
    }

    const invalid = setup({ responses: [{ content: 'not valid json' }] });
    try {
      const session = await seedSession(invalid.storage);
      const archived = await invalid.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(invalid.diagnostics.some((item) => item.message.includes('不是合法 JSON'))).toBe(true);
    } finally {
      invalid.storage.close();
    }

    const slow = setup({ timeoutMs: 20, responses: [{ content: '[]', delayMs: 500 }] });
    try {
      const session = await seedSession(slow.storage);
      const archived = await slow.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(archived?.memoryExtractedAt).toBeUndefined();
      expect(slow.diagnostics.some((item) => item.message.includes('超时'))).toBe(true);
    } finally {
      slow.storage.close();
    }
  });

  it('rejects secret and evidence-less candidates and masks PII', async () => {
    const env = setup({
      responses: [
        {
          content: JSON.stringify([
            {
              kind: 'semantic',
              scope: 'user',
              content: 'API key 是 sk-test-secret-1234',
              evidence: ['用户消息'],
            },
            { kind: 'semantic', scope: 'user', content: '缺少证据的内容' },
            {
              kind: 'semantic',
              scope: 'user',
              key: 'user.contact',
              content: '联系人是 alice@example.com',
              evidence: ['用户消息 alice@example.com'],
            },
          ]),
        },
      ],
    });
    try {
      const session = await seedSession(env.storage);
      await env.service.setArchived(session.id, true);
      const memories = env.memory.listMemories({ scope: 'user', includeQuarantined: true });
      expect(memories).toHaveLength(1);
      expect(memories[0]).toMatchObject({
        key: 'user.contact',
        content: '联系人是 [email]',
        evidence: ['用户消息 [email]'],
        origin: 'assistant',
        quarantined: false,
      });
      expect(env.diagnostics.some((item) => item.message.includes('被拒绝'))).toBe(true);
      expect(JSON.stringify(memories)).not.toContain('sk-test-secret-1234');
    } finally {
      env.storage.close();
    }
  });

  it('skips extraction for sessions without visible messages', async () => {
    const env = setup({ responses: [{ content: '[]' }] });
    try {
      const session = await env.storage.sessions.createSession({
        workspaceId: 'ws-empty',
        title: '空会话',
        modelRef: 'P/m',
        permissionMode: 'auto',
      });
      const archived = await env.service.setArchived(session.id, true);
      expect(archived?.archived).toBe(true);
      expect(archived?.memoryExtractedAt).toBeUndefined();
      expect(env.model.calls).toHaveLength(0);
    } finally {
      env.storage.close();
    }
  });
});
