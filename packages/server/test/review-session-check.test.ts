import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createServerApp } from '../src/app.js';
import type { ServerApp } from '../src/index.js';
import { api, createTempRoot, jsonOf, ScriptedServerModel, writeValidModels } from './helpers.js';

describe('review session detection', () => {
  it('uses lightweight review/run queries instead of building session detail on message send', async () => {
    const { root, appHome, workspaceDir } = createTempRoot('cra2-review-light-');
    const model = new ScriptedServerModel([{ kind: 'text', text: '收到' }]);
    const handle = await createServerApp({
      appHome,
      env: { HOME: root },
      llm: model,
      token: 'test-token',
      logger: { info: () => undefined, error: () => undefined },
    });
    try {
      const server: ServerApp = {
        token: handle.token,
        url: 'http://127.0.0.1',
        fetch: (request) => handle.app.fetch(request),
        close: () => handle.close(),
      };
      await writeValidModels(server);
      const workspaceResponse = await api(server, '/api/workspaces', {
        method: 'POST',
        json: { path: workspaceDir },
      });
      expect(workspaceResponse.status).toBe(201);
      const workspace = await jsonOf<{ workspace: { id: string } }>(workspaceResponse);
      const sessionResponse = await api(server, '/api/sessions', {
        method: 'POST',
        json: { workspaceId: workspace.workspace.id },
      });
      expect(sessionResponse.status).toBe(201);
      const session = await jsonOf<{ session: { id: string } }>(sessionResponse);

      let detailCalls = 0;
      let changeCalls = 0;
      let runCalls = 0;
      let reviewCalls = 0;
      const readModel = handle.ctx.readModel;
      readModel.getSessionDetail = () => {
        detailCalls += 1;
        throw new Error('message send must not build SessionDetail');
      };
      readModel.listSessionChanges = () => {
        changeCalls += 1;
        throw new Error('message send must not compute session changes');
      };
      const originalListRuns = readModel.listRuns.bind(readModel);
      readModel.listRuns = (sessionId) => {
        runCalls += 1;
        return originalListRuns(sessionId);
      };
      const originalListReviews = readModel.listReviews.bind(readModel);
      readModel.listReviews = (filter) => {
        reviewCalls += 1;
        return originalListReviews(filter);
      };

      const sent = await api(server, `/api/sessions/${session.session.id}/messages`, {
        method: 'POST',
        json: { text: '你好' },
      });
      expect(sent.status).toBe(202);
      expect(detailCalls).toBe(0);
      expect(changeCalls).toBe(0);
      expect(runCalls).toBeGreaterThanOrEqual(1);
      expect(reviewCalls).toBeGreaterThanOrEqual(1);
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });
});
