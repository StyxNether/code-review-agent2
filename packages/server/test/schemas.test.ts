import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  ApprovalListResponseSchema,
  BootstrapResponseSchema,
  ConfigSnapshotSchema,
  ErrorEnvelopeSchema,
  EventsResponseSchema,
  FileContentResponseSchema,
  FileTreeResponseSchema,
  MemoryCreateResponseSchema,
  MemoryDeleteResponseSchema,
  MemoryDetailResponseSchema,
  MemoryListResponseSchema,
  MemorySearchResponseSchema,
  MemoryUpdateResponseSchema,
  ProviderModelsResponseSchema,
  ReviewCreateResponseSchema,
  ReviewListResponseSchema,
  ReviewResponseSchema,
  SendMessageResponseSchema,
  SessionDeleteResponseSchema,
  SessionDetailResponseSchema,
  SessionPatchResponseSchema,
  SessionResponseSchema,
  UndoResponseSchema,
  UsageResponseSchema,
  WorkspaceListResponseSchema,
  WorkspaceResponseSchema,
} from '@cra2/protocol';
import {
  api,
  createTestServer,
  jsonOf,
  ScriptedServerModel,
  writeValidModels,
} from './helpers.js';

const REVIEW_JSON = JSON.stringify({
  files: [
    {
      file: 'sample.txt',
      findings: [
        {
          severity: '建议',
          location: 'sample.txt:1',
          issue: '示例问题',
          suggestion: '示例建议',
        },
      ],
      summary: '示例文件',
    },
  ],
  summary: '整体示例摘要',
});

async function waitForRunDone(
  server: Parameters<typeof api>[0],
  sessionId: string,
): Promise<void> {
  for (let attempt = 0; attempt < 150; attempt += 1) {
    const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
      await api(server, `/api/sessions/${sessionId}`),
    );
    if (detail.runs.length > 0 && detail.runs.every((run) => run.status !== 'running')) {
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 30));
  }
  throw new Error('run did not finish in time');
}

describe('response schema conformance', () => {
  it('validates every REST response shape against the shared protocol schemas', async () => {
    const model = new ScriptedServerModel([
      { kind: 'text', text: '示例回答。' },
      { kind: 'text', text: REVIEW_JSON },
    ]);
    const t = await createTestServer({
      model,
      extraOptions: {
        fetch: (async () =>
          new Response(JSON.stringify({ data: [{ id: 'mock-model' }] }), {
            status: 200,
            headers: { 'content-type': 'application/json' },
          })) as typeof fetch,
      },
    });
    try {
      await writeValidModels(t.server);
      writeFileSync(path.join(t.workspaceDir, 'sample.txt'), 'sample line\n');

      BootstrapResponseSchema.parse(await jsonOf(await api(t.server, '/api/bootstrap')));
      ConfigSnapshotSchema.parse(await jsonOf(await api(t.server, '/api/config')));
      ProviderModelsResponseSchema.parse(
        await jsonOf(
          await api(t.server, '/api/config/provider-models', {
            method: 'POST',
            json: { modelRef: 'Test/mock-model' },
          }),
        ),
      );

      const workspaceResponse = WorkspaceResponseSchema.parse(
        await jsonOf(await api(t.server, '/api/workspaces', { method: 'POST', json: { path: t.workspaceDir } })),
      );
      WorkspaceListResponseSchema.parse(await jsonOf(await api(t.server, '/api/workspaces')));
      const workspaceId = workspaceResponse.workspace.id;

      FileTreeResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/workspaces/${workspaceId}/files/tree?path=.&depth=2`)),
      );
      FileContentResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/files/content?workspaceId=${workspaceId}&path=sample.txt`)),
      );

      const created = SessionResponseSchema.parse(
        await jsonOf(
          await api(t.server, '/api/sessions', {
            method: 'POST',
            json: { workspaceId, title: '契约测试', permissionMode: 'auto' },
          }),
        ),
      );
      const sessionId = created.session.id;

      const sent = SendMessageResponseSchema.parse(
        await jsonOf(
          await api(t.server, `/api/sessions/${sessionId}/messages`, {
            method: 'POST',
            json: { text: '你好', clientMessageId: 'schema-1' },
          }),
        ),
      );
      expect(sent.runId).toBeTruthy();
      await waitForRunDone(t.server, sessionId);

      SessionDetailResponseSchema.parse(await jsonOf(await api(t.server, `/api/sessions/${sessionId}`)));
      EventsResponseSchema.parse(await jsonOf(await api(t.server, `/api/sessions/${sessionId}/events?after=0`)));
      ApprovalListResponseSchema.parse(await jsonOf(await api(t.server, '/api/approvals?status=pending')));
      UsageResponseSchema.parse(await jsonOf(await api(t.server, '/api/usage')));
      UsageResponseSchema.parse(await jsonOf(await api(t.server, `/api/usage?sessionId=${sessionId}`)));

      SessionPatchResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/sessions/${sessionId}`, { method: 'PATCH', json: { title: '新标题' } })),
      );
      UndoResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/sessions/${sessionId}/undo`, { method: 'POST', json: {} })),
      );

      const createdMemory = MemoryCreateResponseSchema.parse(
        await jsonOf(
          await api(t.server, '/api/memory', {
            method: 'POST',
            json: {
              scope: 'user',
              kind: 'semantic',
              content: '契约测试记忆内容',
              evidence: ['测试'],
            },
          }),
        ),
      );
      MemoryListResponseSchema.parse(await jsonOf(await api(t.server, '/api/memory?scope=user')));
      MemoryDetailResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/memory/${createdMemory.memory.id}`)),
      );
      MemoryUpdateResponseSchema.parse(
        await jsonOf(
          await api(t.server, `/api/memory/${createdMemory.memory.id}`, {
            method: 'PATCH',
            json: { importance: 0.7 },
          }),
        ),
      );
      MemorySearchResponseSchema.parse(
        await jsonOf(await api(t.server, '/api/memory/search?q=契约测试')),
      );
      MemoryDeleteResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/memory/${createdMemory.memory.id}`, { method: 'DELETE' })),
      );

      const review = ReviewCreateResponseSchema.parse(
        await jsonOf(
          await api(t.server, '/api/reviews', {
            method: 'POST',
            json: { workspaceId, paths: ['sample.txt'] },
          }),
        ),
      );
      ReviewListResponseSchema.parse(await jsonOf(await api(t.server, '/api/reviews')));
      ReviewResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/reviews/${review.review.runId}`)),
      );

      SessionDeleteResponseSchema.parse(
        await jsonOf(await api(t.server, `/api/sessions/${sessionId}`, { method: 'DELETE' })),
      );
      const notFound = await api(t.server, `/api/sessions/${sessionId}`);
      ErrorEnvelopeSchema.parse(await jsonOf(notFound));
    } finally {
      await t.cleanup();
    }
  });
});
