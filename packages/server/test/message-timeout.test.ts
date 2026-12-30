import { rmSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { createServerApp } from '../src/app.js';
import { DurableWaitTimeoutError, EventHub } from '../src/sse.js';
import type { ServerApp } from '../src/index.js';
import { api, createTempRoot, jsonOf, writeValidModels } from './helpers.js';

interface ErrorEnvelopeShape {
  error: { code: string; message: string };
}

describe('message start timeout', () => {
  it('maps the durable wait timeout to run_start_timeout and cancels the waiter', async () => {
    const { root, appHome, workspaceDir } = createTempRoot('cra2-timeout-');
    const handle = await createServerApp({
      appHome,
      env: { HOME: root },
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

      handle.ctx.getOrCreateAgent = () =>
        ({
          agent: {
            getActiveRunId: () => undefined,
            sendMessage: () => new Promise(() => undefined),
          },
        }) as unknown as ReturnType<typeof handle.ctx.getOrCreateAgent>;

      let cancelCalled = false;
      handle.ctx.hub.waitForDurable = () => ({
        promise: new Promise((_, reject) => {
          setTimeout(() => reject(new DurableWaitTimeoutError()), 5);
        }),
        cancel: () => {
          cancelCalled = true;
        },
      });

      const response = await api(server, `/api/sessions/${session.session.id}/messages`, {
        method: 'POST',
        json: { text: '你好' },
      });
      expect(response.status).toBe(500);
      const body = await jsonOf<ErrorEnvelopeShape>(response);
      expect(body.error.code).toBe('run_start_timeout');
      expect(body.error.message).toContain('启动运行超时');
      expect(cancelCalled).toBe(true);
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects waitForDurable with a typed timeout error', async () => {
    const hub = new EventHub();
    await expect(hub.waitForDurable('s1', () => true, 5).promise).rejects.toBeInstanceOf(
      DurableWaitTimeoutError,
    );
  });
});
