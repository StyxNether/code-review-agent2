import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  api,
  createTestServer,
  createTempRoot,
  jsonOf,
  ScriptedServerModel,
  writeValidModels,
} from './helpers.js';
import { createServer, type ServerApp } from '../src/index.js';
import { createServerApp } from '../src/app.js';

interface ErrorEnvelopeShape {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

/** OpenAI-compatible SSE completion used by fake-fetch end-to-end review tests. */
function reviewStreamResponse(reviewJson: string): Response {
  const encoder = new TextEncoder();
  const chunks = [
    `data: ${JSON.stringify({
      id: 'chatcmpl-review',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'review-model',
      choices: [
        { index: 0, delta: { role: 'assistant', content: reviewJson }, finish_reason: null },
      ],
    })}\n\n`,
    `data: ${JSON.stringify({
      id: 'chatcmpl-review',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'review-model',
      choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
    })}\n\n`,
    'data: [DONE]\n\n',
  ];
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

async function createWorkspaceAndSession(
  server: ServerApp,
  workspaceDir: string,
  sessionInput: { permissionMode?: 'ask' | 'auto' | 'full'; modelRef?: string } = {},
): Promise<{ workspaceId: string; sessionId: string }> {
  const workspaceResponse = await api(server, '/api/workspaces', {
    method: 'POST',
    json: { path: workspaceDir },
  });
  expect(workspaceResponse.status).toBe(201);
  const workspace = await jsonOf<{ workspace: { id: string } }>(workspaceResponse);
  const sessionResponse = await api(server, '/api/sessions', {
    method: 'POST',
    json: {
      workspaceId: workspace.workspace.id,
      ...(sessionInput.permissionMode !== undefined
        ? { permissionMode: sessionInput.permissionMode }
        : {}),
      ...(sessionInput.modelRef !== undefined ? { modelRef: sessionInput.modelRef } : {}),
    },
  });
  expect(sessionResponse.status).toBe(201);
  const session = await jsonOf<{ session: { id: string } }>(sessionResponse);
  return { workspaceId: workspace.workspace.id, sessionId: session.session.id };
}

describe('server security baseline', () => {
  it('serves health publicly, rejects unauthenticated API calls, exchanges token for HttpOnly cookie', async () => {
    const t = await createTestServer();
    try {
      const health = await t.server.fetch(new Request('http://127.0.0.1/api/health'));
      expect(health.status).toBe(200);
      const healthBody = await jsonOf<{ ok: boolean; name: string; version: string }>(health);
      expect(healthBody.ok).toBe(true);
      expect(healthBody.name).toBe('code-review-agent2');
      expect(healthBody.version).toBe('1.0.0');

      const unauth = await t.server.fetch(new Request('http://127.0.0.1/api/bootstrap'));
      expect(unauth.status).toBe(401);
      const unauthBody = await jsonOf<ErrorEnvelopeShape>(unauth);
      expect(unauthBody.error.code).toBe('unauthorized');

      const unauthStream = await t.server.fetch(new Request('http://127.0.0.1/api/sessions/s1/stream'));
      expect(unauthStream.status).toBe(401);

      const badToken = await t.server.fetch(
        new Request('http://127.0.0.1/api/auth/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: 'wrong-token' }),
        }),
      );
      expect(badToken.status).toBe(401);
      expect((await jsonOf<ErrorEnvelopeShape>(badToken)).error.code).toBe('invalid_token');

      const login = await t.server.fetch(
        new Request('http://127.0.0.1/api/auth/session', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ token: t.server.token }),
        }),
      );
      expect(login.status).toBe(200);
      const setCookie = login.headers.get('set-cookie') ?? '';
      expect(setCookie).toContain('cra2_session=');
      expect(setCookie).toContain('HttpOnly');
      expect(setCookie).toContain('SameSite=Strict');
      const cookie = setCookie.split(';')[0] ?? '';
      const cookieResponse = await t.server.fetch(
        new Request('http://127.0.0.1/api/bootstrap', { headers: { cookie } }),
      );
      expect(cookieResponse.status).toBe(200);
      const bootstrap = await jsonOf<{
        needsOnboarding: boolean;
        presets: unknown[];
        workspaces: unknown[];
        sessions: unknown[];
        environment: { platform: string; cwd: string };
        config: { data_dir: string; models: unknown };
      }>(cookieResponse);
      expect(bootstrap.needsOnboarding).toBe(true);
      expect(bootstrap.presets.length).toBeGreaterThan(0);
      expect(bootstrap.workspaces).toEqual([]);
      expect(bootstrap.sessions).toEqual([]);
      expect(bootstrap.environment.platform).toBe(process.platform);
      expect(bootstrap.config.models).toBeNull();

      const bearer = await api(t.server, '/api/bootstrap');
      expect(bearer.status).toBe(200);

      const evilOrigin = await t.server.fetch(
        new Request('http://127.0.0.1/api/bootstrap', {
          headers: { authorization: `Bearer ${t.server.token}`, origin: 'http://evil.example' },
        }),
      );
      expect(evilOrigin.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(evilOrigin)).error.code).toBe('invalid_origin');

      const localOrigin = await t.server.fetch(
        new Request('http://127.0.0.1/api/bootstrap', {
          headers: { authorization: `Bearer ${t.server.token}`, origin: 'http://127.0.0.1' },
        }),
      );
      expect(localOrigin.status).toBe(200);
      expect(localOrigin.headers.get('content-security-policy')).toContain("default-src 'self'");
      expect(localOrigin.headers.get('x-content-type-options')).toBe('nosniff');
      expect(localOrigin.headers.get('x-frame-options')).toBe('DENY');

      const badHost = await t.server.fetch(new Request('http://evil.example/api/health'));
      expect(badHost.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(badHost)).error.code).toBe('invalid_host');
    } finally {
      await t.cleanup();
    }
  });

  it('serves the built SPA with CSP and safe fallback behaviour', async () => {
    const temp = createTempRoot();
    const dist = path.join(temp.root, 'webdist');
    mkdirSync(path.join(dist, 'assets'), { recursive: true });
    writeFileSync(
      path.join(dist, 'index.html'),
      '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/app.js"></script></body></html>',
    );
    writeFileSync(path.join(dist, 'assets', 'app.js'), 'console.log("ok");');
    const server = await createServer({
      appHome: temp.appHome,
      env: { HOME: temp.root },
      llm: new ScriptedServerModel([]),
      token: 'test-token',
      probe: async (resolved) => ({
        status: 'ok',
        detail: '',
        model: resolved.model,
        modelRef: resolved.modelRef,
      }),
      webDistDir: dist,
    });
    try {
      const index = await server.fetch(new Request('http://127.0.0.1/'));
      expect(index.status).toBe(200);
      expect(index.headers.get('content-type')).toContain('text/html');
      expect(index.headers.get('content-security-policy')).toContain("script-src 'self'");
      expect(index.headers.get('content-security-policy')).toContain("object-src 'none'");
      expect(await index.text()).toContain('<div id="root">');

      const asset = await server.fetch(new Request('http://127.0.0.1/assets/app.js'));
      expect(asset.status).toBe(200);
      expect(asset.headers.get('content-type')).toContain('text/javascript');
      expect(asset.headers.get('cache-control')).toContain('immutable');

      const spaRoute = await server.fetch(new Request('http://127.0.0.1/sessions/abc'));
      expect(spaRoute.status).toBe(200);
      expect(await spaRoute.text()).toContain('<div id="root">');

      const missingAsset = await server.fetch(new Request('http://127.0.0.1/assets/missing.js'));
      expect(missingAsset.status).toBe(404);
      const traversal = await server.fetch(new Request('http://127.0.0.1/%2e%2e/secret.txt'));
      expect(traversal.status).toBe(404);
      const unknownApi = await api(server, '/api/nope');
      expect(unknownApi.status).toBe(404);
      expect((await jsonOf<ErrorEnvelopeShape>(unknownApi)).error.code).toBe('not_found');
    } finally {
      await server.close();
      rmSync(temp.root, { recursive: true, force: true });
    }
  });
});

describe('config and onboarding endpoints', () => {
  it('enforces API key write semantics and never returns plaintext keys', async () => {
    const t = await createTestServer();
    try {
      await writeValidModels(t.server, 'sk-test-secret-key-1234');
      const snapshotResponse = await api(t.server, '/api/config');
      expect(snapshotResponse.status).toBe(200);
      const snapshotText = await snapshotResponse.text();
      expect(snapshotText).not.toContain('sk-test-secret-key-1234');
      const snapshot = JSON.parse(snapshotText) as {
        needs_onboarding: boolean;
        models: { default: string; providers: Array<{ has_api_key: boolean; api_key_masked?: string }> };
        settings: { permissionMode: string; rounds: { default: number } };
      };
      expect(snapshot.needs_onboarding).toBe(false);
      expect(snapshot.models.providers[0]?.has_api_key).toBe(true);
      expect(snapshot.models.providers[0]?.api_key_masked).toContain('***');

      const modelsPath = path.join(t.appHome, 'models.json');
      const before = readFileSync(modelsPath, 'utf8');

      // Empty string is invalid (422) and must not touch disk.
      const emptyKey = await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Test/mock-model',
            providers: [{ name: 'Test', base_url: 'http://127.0.0.1:1', models: ['mock-model'], api_key: '' }],
          },
        },
      });
      expect(emptyKey.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(emptyKey)).error.code).toBe('validation_error');
      expect(readFileSync(modelsPath, 'utf8')).toBe(before);

      // Omitted api_key keeps the stored key.
      const keep = await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Test/mock-model',
            providers: [{ name: 'Test', base_url: 'http://127.0.0.1:1', models: ['mock-model'] }],
          },
        },
      });
      expect(keep.status).toBe(200);
      const savedModels = JSON.parse(readFileSync(modelsPath, 'utf8')) as {
        providers: Array<{ api_key?: string }>;
      };
      expect(savedModels.providers[0]?.api_key).toBe('sk-test-secret-key-1234');

      // Explicit null clears the stored key.
      const cleared = await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Test/mock-model',
            providers: [{ name: 'Test', base_url: 'http://127.0.0.1:1', models: ['mock-model'], api_key: null }],
          },
        },
      });
      expect(cleared.status).toBe(200);
      const clearedSnapshot = await jsonOf<{
        models: { providers: Array<{ has_api_key: boolean; api_key_masked?: string }> };
      }>(cleared);
      expect(clearedSnapshot.models.providers[0]?.has_api_key).toBe(false);
      expect(clearedSnapshot.models.providers[0]?.api_key_masked).toBeUndefined();

      // Settings updates persist and are merged with defaults.
      const settings = await api(t.server, '/api/config', {
        method: 'PUT',
        json: { settings: { permissionMode: 'auto' } },
      });
      expect(settings.status).toBe(200);
      const settingsSnapshot = await jsonOf<{ settings: { permissionMode: string } }>(settings);
      expect(settingsSnapshot.settings.permissionMode).toBe('auto');
      const settingsFile = JSON.parse(readFileSync(path.join(t.appHome, 'settings.json'), 'utf8')) as {
        permissionMode: string;
      };
      expect(settingsFile.permissionMode).toBe('auto');

      // Empty config write is rejected by schema.
      const emptyWrite = await api(t.server, '/api/config', { method: 'PUT', json: {} });
      expect(emptyWrite.status).toBe(422);
    } finally {
      await t.cleanup();
    }
  });

  it('completes onboarding (plain and env storage) and runs config test via injected probe', async () => {
    const t = await createTestServer();
    try {
      const onboarding = await api(t.server, '/api/onboarding', {
        method: 'POST',
        json: {
          provider: {
            preset_id: 'deepseek',
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            models: ['deepseek-flash'],
            api_key: 'sk-onboard-secret-9876',
          },
          default: 'DeepSeek/deepseek-flash',
          api_key_storage: 'plain',
        },
      });
      expect(onboarding.status).toBe(200);
      const onboardText = await onboarding.text();
      expect(onboardText).not.toContain('sk-onboard-secret-9876');
      const onboardBody = JSON.parse(onboardText) as {
        config: { needs_onboarding: boolean; models: { providers: Array<{ api_key_masked?: string }> } };
      };
      expect(onboardBody.config.needs_onboarding).toBe(false);
      expect(onboardBody.config.models.providers[0]?.api_key_masked).toContain('***');

      const bootstrap = await jsonOf<{ needsOnboarding: boolean }>(await api(t.server, '/api/bootstrap'));
      expect(bootstrap.needsOnboarding).toBe(false);

      const probe = await api(t.server, '/api/config/test', {
        method: 'POST',
        json: { modelRef: 'DeepSeek/deepseek-flash' },
      });
      expect(probe.status).toBe(200);
      const probeBody = await jsonOf<{ status: string; modelRef: string; model: string }>(probe);
      expect(probeBody.status).toBe('ok');
      expect(probeBody.modelRef).toBe('DeepSeek/deepseek-flash');

      const unknownModel = await api(t.server, '/api/config/test', {
        method: 'POST',
        json: { modelRef: 'Missing/model' },
      });
      expect(unknownModel.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(unknownModel)).error.code).toBe('unknown_provider');

      const envKeyWithoutWriter = await api(t.server, '/api/config/env-key', {
        method: 'POST',
        json: { provider: 'DeepSeek', api_key: 'sk-should-not-store-1111' },
      });
      expect(envKeyWithoutWriter.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(envKeyWithoutWriter)).error.code).toBe('env_var_invalid');
    } finally {
      await t.cleanup();
    }

    const envCalls: Array<{ name: string; value: string }> = [];
    const t2 = await createTestServer({
      envWriter: {
        set(name, value) {
          envCalls.push({ name, value });
        },
        remove() {
          // no-op for test
        },
      },
    });
    try {
      const onboarding = await api(t2.server, '/api/onboarding', {
        method: 'POST',
        json: {
          provider: {
            preset_id: 'deepseek',
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            models: ['deepseek-flash'],
            api_key: 'sk-env-secret-5555',
          },
          default: 'DeepSeek/deepseek-flash',
          api_key_storage: 'env',
        },
      });
      expect(onboarding.status).toBe(200);
      const body = await jsonOf<{ envVar?: string; envPersisted?: boolean }>(onboarding);
      expect(body.envVar).toBe('CRA2_DEEPSEEK_API_KEY');
      expect(body.envPersisted).toBe(true);
      expect(envCalls).toContainEqual({ name: 'CRA2_DEEPSEEK_API_KEY', value: 'sk-env-secret-5555' });
      const modelsRaw = readFileSync(path.join(t2.appHome, 'models.json'), 'utf8');
      expect(modelsRaw).not.toContain('sk-env-secret-5555');

      // Switching an existing plaintext key to env storage clears the stored
      // plaintext key and updates the environment registration.
      const inlineWrite = await api(t2.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'DeepSeek/deepseek-flash',
            providers: [
              {
                name: 'DeepSeek',
                base_url: 'https://api.deepseek.com',
                models: ['deepseek-flash'],
                api_key: 'sk-inline-plain-777',
              },
            ],
          },
        },
      });
      expect(inlineWrite.status).toBe(200);
      expect(readFileSync(path.join(t2.appHome, 'models.json'), 'utf8')).toContain('sk-inline-plain-777');
      const envKey = await api(t2.server, '/api/config/env-key', {
        method: 'POST',
        json: { provider: 'DeepSeek', api_key: 'sk-env-switch-9999' },
      });
      expect(envKey.status).toBe(200);
      const envKeyBody = await jsonOf<{
        envVar: string;
        setAt: string;
        config: { models: { providers: Array<{ has_api_key: boolean; api_key_masked?: string }> } };
      }>(envKey);
      expect(envKeyBody.envVar).toBe('CRA2_DEEPSEEK_API_KEY');
      expect(envKeyBody.config.models.providers[0]?.has_api_key).toBe(true);
      expect(envKeyBody.config.models.providers[0]?.api_key_masked).toContain('***');
      expect(envCalls).toContainEqual({ name: 'CRA2_DEEPSEEK_API_KEY', value: 'sk-env-switch-9999' });
      const afterEnvKey = readFileSync(path.join(t2.appHome, 'models.json'), 'utf8');
      expect(afterEnvKey).not.toContain('sk-inline-plain-777');
      expect(afterEnvKey).not.toContain('sk-env-switch-9999');
    } finally {
      await t2.cleanup();
    }
  });
});

describe('workspaces, sessions and files', () => {
  it('validates workspaces, browses files safely and rejects credential paths', async () => {
    const t = await createTestServer();
    try {
      await writeValidModels(t.server);
      writeFileSync(path.join(t.workspaceDir, 'sample.txt'), 'hello\nworld\n');
      writeFileSync(path.join(t.workspaceDir, '.env'), 'SECRET=sk-should-not-leak-123456\n');
      writeFileSync(path.join(t.workspaceDir, 'cert.pem'), 'PEMDATA\n');
      mkdirSync(path.join(t.workspaceDir, '.ssh'), { recursive: true });
      writeFileSync(path.join(t.workspaceDir, '.ssh', 'id_rsa'), 'PRIVATE KEY DATA\n');
      mkdirSync(path.join(t.workspaceDir, '.cra2'), { recursive: true });
      writeFileSync(path.join(t.workspaceDir, '.cra2', 'models.json'), '{"api_key":"sk-hidden"}\n');

      const missing = await api(t.server, '/api/workspaces', {
        method: 'POST',
        json: { path: path.join(t.workspaceDir, 'does-not-exist') },
      });
      expect(missing.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(missing)).error.code).toBe('workspace_not_found');

      const forbidden = await api(t.server, '/api/workspaces', {
        method: 'POST',
        json: { path: t.appHome },
      });
      expect(forbidden.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(forbidden)).error.code).toBe('workspace_invalid');

      const created = await api(t.server, '/api/workspaces', {
        method: 'POST',
        json: { path: t.workspaceDir, name: '示例工作区' },
      });
      expect(created.status).toBe(201);
      const workspace = await jsonOf<{ workspace: { id: string; path: string; pathReal: string; name: string } }>(
        created,
      );
      expect(workspace.workspace.name).toBe('示例工作区');
      const workspaceId = workspace.workspace.id;

      const list = await jsonOf<{ workspaces: unknown[] }>(await api(t.server, '/api/workspaces'));
      expect(list.workspaces).toHaveLength(1);

      const tree = await api(t.server, `/api/workspaces/${workspaceId}/files/tree?path=.&depth=2`);
      expect(tree.status).toBe(200);
      const treeBody = await jsonOf<{ tree: string; depth: number; truncated: boolean }>(tree);
      expect(treeBody.tree).toContain('sample.txt');
      expect(treeBody.depth).toBe(2);
      expect(treeBody.tree).not.toContain('.env');
      expect(treeBody.tree).not.toContain('.ssh');
      expect(treeBody.tree).not.toContain('id_rsa');
      expect(treeBody.tree).not.toContain('cert.pem');
      expect(treeBody.tree).not.toContain('.cra2');
      expect(treeBody.tree).not.toContain('models.json');

      const credentialTree = await api(
        t.server,
        `/api/workspaces/${workspaceId}/files/tree?path=.ssh&depth=2`,
      );
      expect(credentialTree.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(credentialTree)).error.code).toBe('credential_path');
      const deniedTree = await api(
        t.server,
        `/api/workspaces/${workspaceId}/files/tree?path=.cra2&depth=1`,
      );
      expect(deniedTree.status).toBe(403);

      const emptyPathTree = await api(t.server, `/api/workspaces/${workspaceId}/files/tree?path=`);
      expect(emptyPathTree.status).toBe(200);
      expect((await jsonOf<{ path: string }>(emptyPathTree)).path).toBe('.');

      const content = await api(
        t.server,
        `/api/files/content?workspaceId=${workspaceId}&path=sample.txt`,
      );
      expect(content.status).toBe(200);
      const contentBody = await jsonOf<{ content: string; encoding?: string; totalLines?: number }>(content);
      expect(contentBody.content).toContain('hello');
      expect(contentBody.content).toContain('world');
      expect(contentBody.totalLines).toBe(2);

      const credential = await api(t.server, `/api/files/content?workspaceId=${workspaceId}&path=.env`);
      expect(credential.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(credential)).error.code).toBe('credential_path');

      const outside = await api(
        t.server,
        `/api/files/content?workspaceId=${workspaceId}&path=../escape.txt`,
      );
      expect(outside.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(outside)).error.code).toBe('path_denied');

      const file404 = await api(
        t.server,
        `/api/files/content?workspaceId=${workspaceId}&path=missing.txt`,
      );
      expect(file404.status).toBe(404);
    } finally {
      await t.cleanup();
    }
  });

  it('creates sessions, updates title/permission/model with events, and deletes', async () => {
    const t = await createTestServer();
    try {
      await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Test/mock-model',
            providers: [
              {
                name: 'Test',
                base_url: 'http://127.0.0.1:1',
                models: ['mock-model', 'other-model'],
                api_key: 'sk-test-secret-key-1234',
              },
            ],
          },
        },
      });
      const { workspaceId, sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      const detail = await jsonOf<{
        session: { title: string; modelRef: string; permissionMode: string; workspaceId: string };
        messages: unknown[];
        runs: unknown[];
        maxContextTokens: number;
      }>(await api(t.server, `/api/sessions/${sessionId}`));
      expect(detail.session.modelRef).toBe('Test/mock-model');
      expect(detail.session.permissionMode).toBe('ask');
      expect(detail.session.workspaceId).toBe(workspaceId);
      expect(detail.maxContextTokens).toBeGreaterThan(0);

      const renamed = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { title: '修复登录 bug' },
      });
      expect(renamed.status).toBe(200);
      expect((await jsonOf<{ session: { title: string } }>(renamed)).session.title).toBe('修复登录 bug');

      const patchedMode = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { permissionMode: 'auto' },
      });
      expect(patchedMode.status).toBe(200);
      expect((await jsonOf<{ session: { permissionMode: string } }>(patchedMode)).session.permissionMode).toBe('auto');

      const switched = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { modelRef: 'Test/other-model' },
      });
      expect(switched.status).toBe(200);
      expect((await jsonOf<{ session: { modelRef: string } }>(switched)).session.modelRef).toBe('Test/other-model');

      const badModel = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { title: '不应写入', modelRef: 'Missing/model' },
      });
      expect(badModel.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(badModel)).error.code).toBe('model_unavailable');
      const unchangedAfterBadPatch = await jsonOf<{ session: { title: string; modelRef: string } }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(unchangedAfterBadPatch.session.title).toBe('修复登录 bug');
      expect(unchangedAfterBadPatch.session.modelRef).toBe('Test/other-model');

      const events = await jsonOf<{
        events: Array<{ seq: number; type: string; data: Record<string, unknown> }>;
        latestSeq: number;
      }>(await api(t.server, `/api/sessions/${sessionId}/events?after=0`));
      const types = events.events.map((event) => event.type);
      expect(types).toContain('session.updated');
      expect(types).toContain('permission.mode_changed');
      expect(types).toContain('session.model_changed');
      const modeEvent = events.events.find((event) => event.type === 'permission.mode_changed');
      expect(modeEvent?.data).toMatchObject({ from: 'ask', to: 'auto', changedBy: 'user' });
      const modelEvent = events.events.find((event) => event.type === 'session.model_changed');
      expect(modelEvent?.data).toMatchObject({ from: 'Test/mock-model', to: 'Test/other-model' });
      expect(typeof modelEvent?.data.reEvaluatedBudget).toBe('boolean');

      // Invalid patch payloads are rejected.
      const emptyPatch = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: {},
      });
      expect(emptyPatch.status).toBe(422);

      const listed = await jsonOf<{ sessions: Array<{ id: string }> }>(await api(t.server, '/api/sessions'));
      expect(listed.sessions.some((session) => session.id === sessionId)).toBe(true);

      const archived = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { archived: true },
      });
      expect(archived.status).toBe(200);
      const listedDefault = await jsonOf<{ sessions: Array<{ id: string }> }>(await api(t.server, '/api/sessions'));
      expect(listedDefault.sessions.some((session) => session.id === sessionId)).toBe(false);
      const listedArchived = await jsonOf<{ sessions: Array<{ id: string }> }>(
        await api(t.server, '/api/sessions?includeArchived=true'),
      );
      expect(listedArchived.sessions.some((session) => session.id === sessionId)).toBe(true);

      // Undo without file restore works even if the workspace directory is gone.
      renameSync(t.workspaceDir, `${t.workspaceDir}-moved`);
      const undoWithoutWorkspace = await api(t.server, `/api/sessions/${sessionId}/undo`, {
        method: 'POST',
        json: {},
      });
      expect(undoWithoutWorkspace.status).toBe(200);
      expect(await jsonOf<{ undone: boolean }>(undoWithoutWorkspace)).toEqual({ undone: false });
      renameSync(`${t.workspaceDir}-moved`, t.workspaceDir);

      const deleted = await api(t.server, `/api/sessions/${sessionId}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      expect(await jsonOf<{ deleted: boolean }>(deleted)).toEqual({ deleted: true });
      const gone = await api(t.server, `/api/sessions/${sessionId}`);
      expect(gone.status).toBe(404);
    } finally {
      await t.cleanup();
    }
  });

  it('rejects permission mode changes while a run is active', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const t = await createTestServer({ steps: [{ kind: 'wait', promise: gate }] });
    try {
      await writeValidModels(t.server);
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir, {
        permissionMode: 'full',
      });
      const send = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '长任务' },
      });
      expect(send.status).toBe(202);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
          await api(t.server, `/api/sessions/${sessionId}`),
        );
        if (detail.runs.some((run) => run.status === 'running')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      const patch = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { permissionMode: 'ask' },
      });
      expect(patch.status).toBe(409);
      expect((await jsonOf<ErrorEnvelopeShape>(patch)).error.code).toBe('run_active');
      const after = await jsonOf<{ session: { permissionMode: string } }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(after.session.permissionMode).toBe('full');
      const events = await jsonOf<{ events: Array<{ type: string }> }>(
        await api(t.server, `/api/sessions/${sessionId}/events?after=0`),
      );
      expect(events.events.some((event) => event.type === 'permission.mode_changed')).toBe(false);
      await api(t.server, `/api/sessions/${sessionId}/cancel`, { method: 'POST', json: {} });
      release();
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
          await api(t.server, `/api/sessions/${sessionId}`),
        );
        if (!detail.runs.some((run) => run.status === 'running')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
    } finally {
      release();
      await t.cleanup();
    }
  });

  it('logs structured permission audit decisions for allow and deny', async () => {
    const logs: string[] = [];
    const model = new ScriptedServerModel([
      {
        kind: 'tool',
        toolCalls: [
          { id: 'call_read', name: 'read_file', args: { path: 'sample.txt' } },
          { id: 'call_deny', name: 'run_command', args: { command: 'sudo rm -rf /', purpose: 'deny audit' } },
        ],
      },
      { kind: 'text', text: '完成' },
    ]);
    const t = await createTestServer({
      model,
      extraOptions: {
        logger: {
          info: (message) => logs.push(message),
          error: () => undefined,
        },
      },
    });
    try {
      await writeValidModels(t.server);
      writeFileSync(path.join(t.workspaceDir, 'sample.txt'), 'hello\n');
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir, {
        permissionMode: 'auto',
      });
      const send = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '检查权限审计' },
      });
      expect(send.status).toBe(202);
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
          await api(t.server, `/api/sessions/${sessionId}`),
        );
        if (detail.runs.length > 0 && detail.runs.every((run) => run.status !== 'running')) {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 10));
      }
      expect(
        logs.some(
          (line) =>
            line.includes('权限审计 allow') &&
            line.includes('tool=read_file') &&
            line.includes('risk=low'),
        ),
      ).toBe(true);
      expect(
        logs.some(
          (line) =>
            line.includes('权限审计 deny') &&
            line.includes('tool=run_command') &&
            line.includes('risk=forbidden'),
        ),
      ).toBe(true);
    } finally {
      await t.cleanup();
    }
  });
});

describe('per-model context budget linkage', () => {
  it('honors the ServerOptions.maxContextTokens override over model metadata', async () => {
    const t = await createTestServer({ extraOptions: { maxContextTokens: 123_456 } });
    try {
      const configured = await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Big/model',
            providers: [
              {
                name: 'Big',
                base_url: 'http://127.0.0.1:1',
                api_key: 'sk-test-secret-key-1234',
                models: [{ name: 'model', context_window: 500_000 }],
              },
            ],
          },
        },
      });
      expect(configured.status).toBe(200);
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      const detail = await jsonOf<{ maxContextTokens: number }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(detail.maxContextTokens).toBe(123_456);
    } finally {
      await t.cleanup();
    }
  });

  it('derives the effective budget from context_window and re-evaluates on model switch', async () => {
    const t = await createTestServer();
    try {
      const configured = await api(t.server, '/api/config', {
        method: 'PUT',
        json: {
          models: {
            default: 'Big/model-a',
            providers: [
              {
                name: 'Big',
                base_url: 'http://127.0.0.1:1',
                api_key: 'sk-test-secret-key-1234',
                models: [
                  { name: 'model-a', context_window: 500_000 },
                  { name: 'model-b', context_window: 200_000 },
                  { name: 'model-c', context_window: 200_000 },
                ],
              },
            ],
          },
        },
      });
      expect(configured.status).toBe(200);
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir);
      const detailA = await jsonOf<{ maxContextTokens: number }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(detailA.maxContextTokens).toBe(500_000);

      const switched = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { modelRef: 'Big/model-b' },
      });
      expect(switched.status).toBe(200);
      const detailB = await jsonOf<{ maxContextTokens: number }>(
        await api(t.server, `/api/sessions/${sessionId}`),
      );
      expect(detailB.maxContextTokens).toBe(200_000);

      // Switching to a model with the same window reports no budget change.
      const sameBudget = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { modelRef: 'Big/model-c' },
      });
      expect(sameBudget.status).toBe(200);
      const events = await jsonOf<{
        events: Array<{ type: string; data: Record<string, unknown> }>;
      }>(await api(t.server, `/api/sessions/${sessionId}/events?after=0`));
      const switches = events.events.filter((event) => event.type === 'session.model_changed');
      expect(switches.map((event) => event.data)).toEqual([
        { from: 'Big/model-a', to: 'Big/model-b', reEvaluatedBudget: true },
        { from: 'Big/model-b', to: 'Big/model-c', reEvaluatedBudget: false },
      ]);
    } finally {
      await t.cleanup();
    }
  });
});

describe('memory and usage endpoints', () => {
  it('expires TTL memories on memory API reads so stale entries never stay active', async () => {
    let now = new Date('2026-01-01T00:00:00.000Z');
    const t = await createTestServer({
      extraOptions: {
        clock: () => now,
        logger: { info: () => undefined, error: () => undefined },
      },
    });
    try {
      const created = await api(t.server, '/api/memory', {
        method: 'POST',
        json: {
          scope: 'user',
          kind: 'episodic',
          content: '一分钟后过期的临时偏好',
          evidence: ['测试'],
          ttl: 60,
        },
      });
      expect(created.status).toBe(201);
      const createdBody = await jsonOf<{ memory: { id: string; status: string; validUntil?: string } }>(
        created,
      );
      expect(createdBody.memory.status).toBe('active');
      expect(createdBody.memory.validUntil).toBe('2026-01-01T00:01:00.000Z');
      const memoryId = createdBody.memory.id;

      now = new Date('2026-01-01T00:01:01.000Z');
      const list = await jsonOf<{ memories: Array<{ id: string; status: string }> }>(
        await api(t.server, '/api/memory?scope=user'),
      );
      expect(list.memories.find((entry) => entry.id === memoryId)?.status).toBe('expired');

      const detail = await jsonOf<{
        memory: { status: string };
        events: Array<{ action: string }>;
      }>(await api(t.server, `/api/memory/${memoryId}`));
      expect(detail.memory.status).toBe('expired');
      expect(detail.events.some((event) => event.action === 'expired')).toBe(true);

      const search = await jsonOf<{ entries: Array<{ id: string }> }>(
        await api(t.server, '/api/memory/search?q=临时偏好'),
      );
      expect(search.entries.some((entry) => entry.id === memoryId)).toBe(false);
    } finally {
      await t.cleanup();
    }
  });

  it('sweeps due TTL memories during server startup before serving requests', async () => {
    const { root, appHome } = createTempRoot('cra2-memory-startup-');
    let now = new Date('2026-01-01T00:00:00.000Z');
    const quietLogger = { info: () => undefined, error: () => undefined };
    let handle = await createServerApp({
      appHome,
      env: { HOME: root },
      clock: () => now,
      token: 'test-token',
      logger: quietLogger,
    });
    try {
      const created = await handle.ctx.memory.remember(
        {
          scope: 'user',
          kind: 'episodic',
          content: '启动时到期的临时记忆',
          evidence: ['测试'],
          ttl: 30,
        },
        { origin: 'user', source: 'user' },
      );
      expect(handle.ctx.memory.getMemory(created.entry.id)?.status).toBe('active');
      await handle.close();

      now = new Date('2026-01-01T00:00:31.000Z');
      handle = await createServerApp({
        appHome,
        env: { HOME: root },
        clock: () => now,
        token: 'test-token',
        logger: quietLogger,
      });
      expect(handle.ctx.memory.getMemory(created.entry.id)?.status).toBe('expired');
      expect(
        handle.ctx.memory
          .listEvents({ memoryId: created.entry.id })
          .some((event) => event.action === 'expired'),
      ).toBe(true);
    } finally {
      await handle.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('supports memory CRUD, search, soft delete and quarantine confirmation', async () => {
    const t = await createTestServer();
    try {
      const created = await api(t.server, '/api/memory', {
        method: 'POST',
        json: {
          scope: 'user',
          kind: 'semantic',
          content: '项目使用 pnpm 管理依赖',
          evidence: ['用户偏好'],
          importance: 0.8,
        },
      });
      expect(created.status).toBe(201);
      const createdBody = await jsonOf<{
        memory: { id: string; content: string; status: string; quarantined: boolean; deletedAt?: string };
        action: string;
      }>(created);
      expect(createdBody.action).toBe('created');
      expect(createdBody.memory.status).toBe('active');
      expect(createdBody.memory.quarantined).toBe(false);
      const memoryId = createdBody.memory.id;

      const list = await jsonOf<{ memories: Array<{ id: string }> }>(
        await api(t.server, '/api/memory?scope=user'),
      );
      expect(list.memories.some((entry) => entry.id === memoryId)).toBe(true);

      const search = await api(t.server, '/api/memory/search?q=pnpm');
      expect(search.status).toBe(200);
      const searchBody = await jsonOf<{ entries: Array<{ id: string }>; mode: string }>(search);
      expect(searchBody.entries.some((entry) => entry.id === memoryId)).toBe(true);

      const detail = await jsonOf<{ memory: { id: string }; events: unknown[] }>(
        await api(t.server, `/api/memory/${memoryId}`),
      );
      expect(detail.memory.id).toBe(memoryId);
      expect(detail.events.length).toBeGreaterThan(0);

      const patched = await api(t.server, `/api/memory/${memoryId}`, {
        method: 'PATCH',
        json: { content: '项目统一使用 pnpm 管理依赖', importance: 0.9 },
      });
      expect(patched.status).toBe(200);
      const patchedBody = await jsonOf<{
        memory: { content: string; importance: number };
        mirrorStale: boolean;
      }>(patched);
      expect(patchedBody.memory).toMatchObject({
        content: '项目统一使用 pnpm 管理依赖',
        importance: 0.9,
      });
      expect(patchedBody.mirrorStale).toBe(false);

      const projectMissing = await jsonOf<{ memories: unknown[] }>(
        await api(t.server, '/api/memory?scope=project'),
      );
      expect(projectMissing.memories).toEqual([]);

      const projectCreated = await jsonOf<{ memory: { id: string } }>(
        await api(t.server, '/api/memory', {
          method: 'POST',
          json: {
            scope: 'project',
            projectId: 'ws-demo',
            kind: 'procedural',
            content: '构建前先运行类型检查',
            evidence: ['README'],
          },
        }),
      );
      const projectList = await jsonOf<{ memories: Array<{ id: string }> }>(
        await api(t.server, '/api/memory?scope=project&projectId=ws-demo'),
      );
      expect(projectList.memories.some((entry) => entry.id === projectCreated.memory.id)).toBe(true);

      const secret = await api(t.server, '/api/memory', {
        method: 'POST',
        json: {
          scope: 'user',
          kind: 'semantic',
          content: '密钥是 sk-abcdef1234567890abcdef',
          evidence: ['不应写入'],
        },
      });
      expect(secret.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(secret)).error.code).toBe('secret_rejected');

      const deleted = await api(t.server, `/api/memory/${memoryId}`, { method: 'DELETE' });
      expect(deleted.status).toBe(200);
      const deletedBody = await jsonOf<{ memory: { deletedAt?: string }; mirrorStale: boolean }>(deleted);
      expect(deletedBody.memory.deletedAt).toBeTruthy();
      expect(deletedBody.mirrorStale).toBe(false);
      const afterDelete = await jsonOf<{ memories: Array<{ id: string }> }>(
        await api(t.server, '/api/memory?scope=user'),
      );
      expect(afterDelete.memories.some((entry) => entry.id === memoryId)).toBe(false);
      const withDeleted = await jsonOf<{ memories: Array<{ id: string }> }>(
        await api(t.server, '/api/memory?scope=user&includeDeleted=true'),
      );
      expect(withDeleted.memories.some((entry) => entry.id === memoryId)).toBe(true);
      const searchAfterDelete = await jsonOf<{ entries: Array<{ id: string }> }>(
        await api(t.server, '/api/memory/search?q=pnpm'),
      );
      expect(searchAfterDelete.entries.some((entry) => entry.id === memoryId)).toBe(false);

      const missing = await api(t.server, '/api/memory/mem_does_not_exist');
      expect(missing.status).toBe(404);
      expect((await jsonOf<ErrorEnvelopeShape>(missing)).error.code).toBe('memory_not_found');
    } finally {
      await t.cleanup();
    }
  });

  it('aggregates usage per session and globally', async () => {
    const model = new ScriptedServerModel([
      { kind: 'text', text: '你好！', usage: { inputTokens: 100, outputTokens: 20, cachedTokens: 40 } },
    ]);
    const t = await createTestServer({ model });
    try {
      await writeValidModels(t.server);
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir, {
        permissionMode: 'auto',
      });
      const send = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '你好' },
      });
      expect(send.status).toBe(202);
      // Wait for the background run to finish.
      for (let attempt = 0; attempt < 100; attempt += 1) {
        const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
          await api(t.server, `/api/sessions/${sessionId}`),
        );
        if (detail.runs[0]?.status === 'completed') {
          break;
        }
        await new Promise((resolve) => setTimeout(resolve, 30));
      }
      const usage = await api(t.server, `/api/usage?sessionId=${sessionId}`);
      expect(usage.status).toBe(200);
      const usageBody = await jsonOf<{
        summary: { calls: number; inputTokens: number; outputTokens: number; cachedTokens?: number; cacheHitRate?: number };
        calls: Array<{ cachedTokens?: number; inputTokens: number }>;
      }>(usage);
      expect(usageBody.summary.calls).toBe(1);
      expect(usageBody.summary.inputTokens).toBe(100);
      expect(usageBody.summary.cachedTokens).toBe(40);
      expect(usageBody.summary.cacheHitRate).toBeCloseTo(0.4, 5);
      expect(usageBody.calls).toHaveLength(1);

      const global = await jsonOf<{ summary: { calls: number }; sessions: Array<{ sessionId: string }> }>(
        await api(t.server, '/api/usage'),
      );
      expect(global.summary.calls).toBe(1);
      expect(global.sessions.some((entry) => entry.sessionId === sessionId)).toBe(true);
    } finally {
      await t.cleanup();
    }
  });
});

describe('session archive memory extraction wiring', () => {
  async function waitForRun(server: ServerApp, sessionId: string, expected: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
        await api(server, `/api/sessions/${sessionId}`),
      );
      if (detail.runs.length >= expected && detail.runs.every((run) => run.status !== 'running')) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('run did not finish in time');
  }

  it('extracts session_summary memory on archive and is idempotent', async () => {
    const extraction = JSON.stringify([
      {
        kind: 'semantic',
        scope: 'project',
        key: 'project.command',
        content: '项目使用 pnpm test 运行测试',
        evidence: ['用户消息：我们项目使用 pnpm test 运行测试'],
        importance: 0.8,
      },
    ]);
    const t = await createTestServer({
      steps: [
        { kind: 'text', text: '好的，记住了。', usage: { inputTokens: 20, outputTokens: 5 } },
        { kind: 'text', text: extraction, usage: { inputTokens: 30, outputTokens: 10 } },
      ],
    });
    try {
      const { workspaceId, sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir, {
        permissionMode: 'auto',
      });
      const send = await api(t.server, `/api/sessions/${sessionId}/messages`, {
        method: 'POST',
        json: { text: '我们项目使用 pnpm test 运行测试', clientMessageId: 'mem-archive-1' },
      });
      expect(send.status).toBe(202);
      await waitForRun(t.server, sessionId, 1);
      const archived = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { archived: true },
      });
      expect(archived.status).toBe(200);
      expect(t.model.calls).toHaveLength(2);
      expect(t.model.calls[1]?.[0]?.content).toContain('会话记忆提取器');
      expect(t.model.calls[1]?.[1]?.content).toContain('我们项目使用 pnpm test 运行测试');

      const memories = await jsonOf<{
        memories: Array<{
          content: string;
          origin: string;
          key: string;
          quarantined: boolean;
          evidence: string[];
        }>;
      }>(await api(t.server, `/api/memory?scope=all&projectId=${workspaceId}`));
      expect(memories.memories).toHaveLength(1);
      expect(memories.memories[0]).toMatchObject({
        content: '项目使用 pnpm test 运行测试',
        origin: 'assistant',
        key: 'project.command',
        quarantined: false,
      });

      // Unarchiving and archiving again must not trigger another extraction.
      expect(
        (await api(t.server, `/api/sessions/${sessionId}`, { method: 'PATCH', json: { archived: false } }))
          .status,
      ).toBe(200);
      expect(
        (await api(t.server, `/api/sessions/${sessionId}`, { method: 'PATCH', json: { archived: true } }))
          .status,
      ).toBe(200);
      expect(t.model.calls).toHaveLength(2);
    } finally {
      await t.cleanup();
    }
  });
});

describe('context compaction summarizer wiring', () => {
  async function waitForRuns(server: ServerApp, sessionId: string, expected: number): Promise<void> {
    for (let attempt = 0; attempt < 200; attempt += 1) {
      const detail = await jsonOf<{ runs: Array<{ status: string }> }>(
        await api(server, `/api/sessions/${sessionId}`),
      );
      if (detail.runs.length >= expected && detail.runs.every((run) => run.status !== 'running')) {
        return;
      }
      await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('run did not finish in time');
  }

  it('uses the session current model for LLM archive summaries and follows model switches', async () => {
    const primary = new ScriptedServerModel([
      { kind: 'text', text: '第一轮回答', usage: { inputTokens: 100, outputTokens: 20 } },
      { kind: 'text', text: '第二轮回答', usage: { inputTokens: 100, outputTokens: 20 } },
      { kind: 'text', text: '第三轮回答', usage: { inputTokens: 100, outputTokens: 20 } },
      { kind: 'text', text: '第四轮回答', usage: { inputTokens: 15000, outputTokens: 1000 } },
      { kind: 'text', text: 'PRIMARY 归档摘要', usage: { inputTokens: 30, outputTokens: 10 } },
      { kind: 'text', text: '第五轮回答', usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    const switched = new ScriptedServerModel([
      { kind: 'text', text: '第六轮回答', usage: { inputTokens: 15000, outputTokens: 1000 } },
      { kind: 'text', text: 'SWITCHED 归档摘要', usage: { inputTokens: 30, outputTokens: 10 } },
      { kind: 'text', text: '第七轮回答', usage: { inputTokens: 10, outputTokens: 5 } },
    ]);
    const t = await createTestServer({
      extraOptions: {
        maxContextTokens: 20_000,
        llm: (session) => (session.modelRef === 'Test/switched' ? switched : primary),
      },
    });
    try {
      const { sessionId } = await createWorkspaceAndSession(t.server, t.workspaceDir, {
        permissionMode: 'auto',
        modelRef: 'Test/primary',
      });
      const send = (text: string, clientMessageId: string): Promise<Response> =>
        api(t.server, `/api/sessions/${sessionId}/messages`, {
          method: 'POST',
          json: { text, clientMessageId },
        });
      const questions = ['第一轮问题', '第二轮问题', '第三轮问题', '第四轮问题'];
      for (let index = 0; index < questions.length; index += 1) {
        expect((await send(questions[index] ?? '', `sum-${String(index + 1)}`)).status).toBe(202);
        await waitForRuns(t.server, sessionId, index + 1);
      }
      // Turn 5 starts with prior usage above the 80% threshold -> compaction.
      expect((await send('第五轮问题', 'sum-5')).status).toBe(202);
      await waitForRuns(t.server, sessionId, 5);
      expect(primary.calls).toHaveLength(6);
      const primarySummaryCall = primary.calls[4];
      expect(primarySummaryCall?.[0]?.role).toBe('system');
      expect(primarySummaryCall?.[0]?.content).toContain('归档摘要器');
      expect(primarySummaryCall?.[1]?.content).toContain('第一轮问题');
      expect(primarySummaryCall?.[1]?.content).toContain('第二轮问题');
      expect(primary.toolSets[4]).toBeUndefined();

      const detailAfterFirst = await jsonOf<{
        messages: Array<{ kind: string; content: string; epoch: number }>;
      }>(await api(t.server, `/api/sessions/${sessionId}`));
      expect(
        detailAfterFirst.messages.some(
          (message) =>
            message.kind === 'internal_summary' &&
            message.content === 'PRIMARY 归档摘要' &&
            message.epoch === 1,
        ),
      ).toBe(true);
      const eventsAfterFirst = await jsonOf<{
        events: Array<{ type: string; data: Record<string, unknown> }>;
      }>(await api(t.server, `/api/sessions/${sessionId}/events?after=0`));
      expect(
        eventsAfterFirst.events.some(
          (event) => event.type === 'context.compacted' && event.data.epoch === 1,
        ),
      ).toBe(true);

      const switchedResponse = await api(t.server, `/api/sessions/${sessionId}`, {
        method: 'PATCH',
        json: { modelRef: 'Test/switched' },
      });
      expect(switchedResponse.status).toBe(200);
      expect((await send('第六轮问题', 'sum-6')).status).toBe(202);
      await waitForRuns(t.server, sessionId, 6);
      expect((await send('第七轮问题', 'sum-7')).status).toBe(202);
      await waitForRuns(t.server, sessionId, 7);
      expect(switched.calls.length).toBe(3);
      expect(switched.calls[1]?.[0]?.content).toContain('归档摘要器');
      expect(switched.calls[1]?.[1]?.content).toContain('既有摘要');
      expect(switched.calls[1]?.[1]?.content).toContain('PRIMARY 归档摘要');
      expect(primary.calls).toHaveLength(6);

      const detailAfterSecond = await jsonOf<{
        messages: Array<{ kind: string; content: string; epoch: number }>;
      }>(await api(t.server, `/api/sessions/${sessionId}`));
      expect(
        detailAfterSecond.messages.some(
          (message) =>
            message.kind === 'internal_summary' &&
            message.content === 'SWITCHED 归档摘要' &&
            message.epoch === 2,
        ),
      ).toBe(true);
      const eventsAfterSecond = await jsonOf<{
        events: Array<{ type: string; data: Record<string, unknown> }>;
      }>(await api(t.server, `/api/sessions/${sessionId}/events?after=0`));
      expect(
        eventsAfterSecond.events
          .filter((event) => event.type === 'context.compacted')
          .map((event) => event.data.epoch),
      ).toEqual([1, 2]);
    } finally {
      await t.cleanup();
    }
  });
});

describe('reviews endpoints', () => {
  it('runs a review against a workspace, persists it, and renders md/json from the same result', async () => {
    const reviewJson = JSON.stringify({
      files: [
        {
          file: 'buggy.py',
          findings: [
            {
              severity: '严重',
              location: '1-2',
              issue: '可能除以零',
              suggestion: '检查分母后再相除',
            },
          ],
          summary: '存在除零风险',
        },
      ],
      summary: '发现 1 个严重问题',
    });
    const model = new ScriptedServerModel([{ kind: 'text', text: reviewJson }]);
    const t = await createTestServer({ model });
    try {
      await writeValidModels(t.server);
      writeFileSync(path.join(t.workspaceDir, 'buggy.py'), 'def divide(a, b):\n    return a / b\n');
      const workspace = await jsonOf<{ workspace: { id: string } }>(
        await api(t.server, '/api/workspaces', { method: 'POST', json: { path: t.workspaceDir } }),
      );
      const workspaceId = workspace.workspace.id;

      const unauthorizedCwd = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { cwd: t.appHome, stdin: 'print(1)' },
      });
      expect(unauthorizedCwd.status).toBe(403);
      expect((await jsonOf<ErrorEnvelopeShape>(unauthorizedCwd)).error.code).toBe('cwd_not_authorized');

      const escapingRelative = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { workspaceId, paths: ['../outside.txt'] },
      });
      expect(escapingRelative.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(escapingRelative)).error.code).toBe('path_outside_workspace');

      const escapingAbsolute = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { workspaceId, paths: [path.join(t.root, 'outside.txt')] },
      });
      expect(escapingAbsolute.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(escapingAbsolute)).error.code).toBe('path_outside_workspace');

      const badReviewModel = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { workspaceId, paths: ['buggy.py'], modelRef: 'Missing/model' },
      });
      expect(badReviewModel.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(badReviewModel)).error.code).toBe('model_unavailable');
      const noReviewsYet = await jsonOf<{ reviews: unknown[] }>(await api(t.server, '/api/reviews'));
      expect(noReviewsYet.reviews).toEqual([]);

      const requested = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { workspaceId, paths: ['buggy.py'] },
      });
      expect(requested.status).toBe(200);
      const body = await jsonOf<{
        review: {
          id: string;
          runId: string;
          sessionId: string;
          workspaceId?: string;
          kind: string;
          result: { summary: string; files: Array<{ file: string; findings: Array<{ severity: string }> }> };
          reportPath?: string;
        };
        exitCode: number;
        usage: { calls: number };
        markdown: string;
        json: string;
      }>(requested);
      expect(body.review.workspaceId).toBe(workspace.workspace.id);
      expect(body.review.result.files[0]?.file).toBe('buggy.py');
      expect(body.review.result.files[0]?.findings[0]?.severity).toBe('严重');
      expect(body.exitCode).toBe(0);
      expect(body.usage.calls).toBeGreaterThanOrEqual(1);
      expect(body.markdown).toContain('# 代码审查报告');
      expect(body.markdown).toContain('buggy.py');
      expect(JSON.parse(body.json)).toEqual(body.review.result);
      expect(body.review.reportPath).toBeTruthy();

      const list = await jsonOf<{ reviews: Array<{ id: string }> }>(
        await api(t.server, `/api/reviews?sessionId=${body.review.sessionId}`),
      );
      expect(list.reviews.some((entry) => entry.id === body.review.id)).toBe(true);

      const byRun = await jsonOf<{ review: { id: string } }>(
        await api(t.server, `/api/reviews/${body.review.runId}`),
      );
      expect(byRun.review.id).toBe(body.review.id);

      const reportMd = await api(t.server, `/api/reviews/${body.review.runId}/report?format=md`);
      expect(reportMd.status).toBe(200);
      expect(reportMd.headers.get('content-type')).toContain('text/markdown');
      expect(await reportMd.text()).toContain('# 代码审查报告');
      const reportJson = await api(t.server, `/api/reviews/${body.review.runId}/report?format=json`);
      expect(reportJson.status).toBe(200);
      expect(JSON.parse(await reportJson.text())).toEqual(body.review.result);

      const missingCwd = await api(t.server, '/api/reviews', {
        method: 'POST',
        json: { stdin: 'print(1)' },
      });
      expect(missingCwd.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(missingCwd)).error.code).toBe('cwd_required');

      const unknown = await api(t.server, '/api/reviews/run_missing');
      expect(unknown.status).toBe(404);
      expect((await jsonOf<ErrorEnvelopeShape>(unknown)).error.code).toBe('review_not_found');

      // Review sessions/records are visible through the session export findings.
      const exported = await api(t.server, `/api/sessions/${body.review.sessionId}/export?format=json`);
      expect(exported.status).toBe(200);
      const exportText = await exported.text();
      expect(exportText).toContain('可能除以零');

      // Review sessions are read-only in chat: reject before creating a run.
      const chatOnReview = await api(t.server, `/api/sessions/${body.review.sessionId}/messages`, {
        method: 'POST',
        json: { text: '继续这个审查会话' },
      });
      expect(chatOnReview.status).toBe(409);
      expect((await jsonOf<ErrorEnvelopeShape>(chatOnReview)).error.code).toBe(
        'review_session_read_only',
      );

      // Reference to an unused import guard for existsSync (kept for temp paths).
      expect(existsSync(path.join(t.workspaceDir, 'buggy.py'))).toBe(true);
    } finally {
      await t.cleanup();
    }
  });

  it('resolves the review default model after onboarding and runtime default switches', async () => {
    const { root, appHome, workspaceDir } = createTempRoot('cra2-review-model-');
    const reviewJson = JSON.stringify({
      files: [{ file: 'buggy.py', findings: [], summary: 'ok' }],
      summary: '整体摘要',
    });
    const requestedUrls: string[] = [];
    const fetchStub: typeof fetch = async (input) => {
      const url =
        typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
      requestedUrls.push(url);
      return reviewStreamResponse(reviewJson);
    };
    const server = await createServer({
      appHome,
      env: { HOME: root },
      fetch: fetchStub,
      token: 'test-token',
      heartbeatMs: 60_000,
    });
    try {
      writeFileSync(path.join(workspaceDir, 'buggy.py'), 'print(1)\n');
      const workspaceResponse = await api(server, '/api/workspaces', {
        method: 'POST',
        json: { path: workspaceDir },
      });
      expect(workspaceResponse.status).toBe(201);
      const workspaceId = (await jsonOf<{ workspace: { id: string } }>(workspaceResponse)).workspace.id;
      const kimiProvider = {
        name: 'Kimi',
        base_url: 'https://api.moonshot.cn/v1',
        models: ['kimi-k3'],
        api_key: 'sk-test-kimi-key-123456',
      };
      const onboarding = await api(server, '/api/onboarding', {
        method: 'POST',
        json: {
          provider: { preset_id: 'kimi', ...kimiProvider },
          default: 'Kimi/kimi-k3',
          api_key_storage: 'plain',
        },
      });
      expect(onboarding.status).toBe(200);

      const runReview = async (extra: Record<string, unknown> = {}): Promise<string> => {
        const response = await api(server, '/api/reviews', {
          method: 'POST',
          json: { workspaceId, paths: ['buggy.py'], ...extra },
        });
        if (response.status !== 200) {
          throw new Error(`review failed: ${String(response.status)} ${await response.text()}`);
        }
        const body = await jsonOf<{ review: { sessionId: string } }>(response);
        const detail = await jsonOf<{ session: { modelRef: string } }>(
          await api(server, `/api/sessions/${body.review.sessionId}`),
        );
        return detail.session.modelRef;
      };

      // Onboarding-selected default is used without restarting the server.
      expect(await runReview()).toBe('Kimi/kimi-k3');
      expect(requestedUrls.at(-1)).toContain('api.moonshot.cn');

      // A runtime default switch (removing the old provider) applies to later reviews.
      const openaiProvider = {
        name: 'OpenAI',
        base_url: 'https://api.openai.com/v1',
        models: ['gpt-6-astra'],
        api_key: 'sk-test-openai-key-654321',
      };
      const switched = await api(server, '/api/config', {
        method: 'PUT',
        json: { models: { default: 'OpenAI/gpt-6-astra', providers: [openaiProvider] } },
      });
      expect(switched.status).toBe(200);
      expect(await runReview()).toBe('OpenAI/gpt-6-astra');
      expect(requestedUrls.at(-1)).toContain('api.openai.com');

      // Explicit request.modelRef keeps priority over the current default.
      const both = await api(server, '/api/config', {
        method: 'PUT',
        json: { models: { default: 'Kimi/kimi-k3', providers: [kimiProvider, openaiProvider] } },
      });
      expect(both.status).toBe(200);
      expect(await runReview({ modelRef: 'OpenAI/gpt-6-astra' })).toBe('OpenAI/gpt-6-astra');
      expect(requestedUrls.at(-1)).toContain('api.openai.com');
      const invalid = await api(server, '/api/reviews', {
        method: 'POST',
        json: { workspaceId, paths: ['buggy.py'], modelRef: 'Missing/model' },
      });
      expect(invalid.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(invalid)).error.code).toBe('model_unavailable');
    } finally {
      await server.close();
    }
  });
});
