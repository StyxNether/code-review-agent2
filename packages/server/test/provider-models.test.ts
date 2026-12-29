import { describe, expect, it } from 'vitest';
import { ProviderModelsResponseSchema } from '@cra2/protocol';
import { api, createTestServer, jsonOf, writeValidModels } from './helpers.js';

interface ErrorEnvelopeShape {
  error: { code: string; message: string; details?: Record<string, unknown> };
}

interface CapturedRequest {
  url: string;
  method: string;
  authorization: string;
}

function fakeFetch(
  handler: (request: CapturedRequest) => Response | Promise<Response>,
): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(
      init?.headers ?? (input instanceof Request ? input.headers : undefined),
    );
    const request: CapturedRequest = {
      url,
      method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
      authorization: headers.get('authorization') ?? '',
    };
    requests.push(request);
    return handler(request);
  };
  return { fetch: impl as typeof fetch, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

async function writeProviderModels(
  server: Parameters<typeof api>[0],
  input: { name: string; baseUrl: string; apiKey?: string | null; models?: string[] },
): Promise<void> {
  const provider = {
    name: input.name,
    base_url: input.baseUrl,
    models: input.models ?? ['mock-model'],
    ...(input.apiKey === undefined || input.apiKey === null ? {} : { api_key: input.apiKey }),
  };
  const response = await api(server, '/api/config', {
    method: 'PUT',
    json: {
      models: {
        default: `${input.name}/${provider.models[0] ?? 'mock-model'}`,
        providers: [provider],
      },
    },
  });
  if (!response.ok) {
    throw new Error(`write config failed: ${String(response.status)} ${await response.text()}`);
  }
}

describe('POST /api/config/provider-models', () => {
  it('lists models from the saved provider base_url/key via GET <base_url>/models', async () => {
    const upstream = fakeFetch(() =>
      jsonResponse({
        data: [{ id: 'zeta' }, { id: 'alpha' }, { id: 'alpha' }, { object: 'model' }],
      }),
    );
    const t = await createTestServer({ extraOptions: { fetch: upstream.fetch } });
    try {
      await writeProviderModels(t.server, {
        name: 'Test',
        baseUrl: 'https://provider.test/v1/',
        apiKey: 'sk-test-secret-key-1234',
      });

      const byProvider = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Test' },
      });
      expect(byProvider.status).toBe(200);
      const providerText = await byProvider.text();
      expect(providerText).not.toContain('sk-test-secret-key-1234');
      expect(ProviderModelsResponseSchema.parse(JSON.parse(providerText))).toEqual({
        provider: 'Test',
        models: ['alpha', 'zeta'],
      });
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]).toEqual({
        url: 'https://provider.test/v1/models',
        method: 'GET',
        authorization: 'Bearer sk-test-secret-key-1234',
      });

      const byModelRef = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { modelRef: 'Test/mock-model' },
      });
      expect(byModelRef.status).toBe(200);
      expect(await jsonOf(byModelRef)).toEqual({ provider: 'Test', models: ['alpha', 'zeta'] });
      expect(upstream.requests).toHaveLength(2);
    } finally {
      await t.cleanup();
    }
  });

  it('returns readable envelopes for unknown providers, missing keys and invalid bodies', async () => {
    const upstream = fakeFetch(() => jsonResponse({ data: [{ id: 'unexpected' }] }));
    const t = await createTestServer({ extraOptions: { fetch: upstream.fetch } });
    try {
      await writeValidModels(t.server, null);

      const unknown = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Missing' },
      });
      expect(unknown.status).toBe(422);
      const unknownBody = await jsonOf<ErrorEnvelopeShape>(unknown);
      expect(unknownBody.error.code).toBe('unknown_provider');
      expect(unknownBody.error.message).toContain('Missing');

      const missingKey = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Test' },
      });
      expect(missingKey.status).toBe(422);
      const missingKeyBody = await jsonOf<ErrorEnvelopeShape>(missingKey);
      expect(missingKeyBody.error.code).toBe('missing_key');
      expect(missingKeyBody.error.message).toContain('API key');

      const empty = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: {},
      });
      expect(empty.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(empty)).error.code).toBe('validation_error');

      const badRef = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { modelRef: 'invalid-ref' },
      });
      expect(badRef.status).toBe(422);
      expect((await jsonOf<ErrorEnvelopeShape>(badRef)).error.code).toBe('validation_error');

      expect(upstream.requests).toHaveLength(0);
    } finally {
      await t.cleanup();
    }
  });

  it('maps upstream failures to readable provider errors with keys masked', async () => {
    const secret = 'sk-test-secret-key-1234';
    const upstream = fakeFetch((request) => {
      if (request.url.includes('unauthorized.test')) {
        return jsonResponse(
          { error: { message: `Incorrect API key provided: ${request.authorization.replace('Bearer ', '')}` } },
          401,
        );
      }
      if (request.url.includes('server.test')) {
        return jsonResponse({ error: { message: 'upstream exploded' } }, 500);
      }
      if (request.url.includes('malformed.test')) {
        return new Response('<html>not json</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        });
      }
      if (request.url.includes('timeout.test')) {
        throw Object.assign(new Error('Request timed out'), { name: 'TimeoutError' });
      }
      return jsonResponse({ data: [] });
    });
    const t = await createTestServer({ extraOptions: { fetch: upstream.fetch } });
    try {
      await writeProviderModels(t.server, {
        name: 'Unauthorized',
        baseUrl: 'https://unauthorized.test/v1',
        apiKey: secret,
      });
      const auth = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Unauthorized' },
      });
      expect(auth.status).toBe(502);
      const authText = await auth.text();
      expect(authText).not.toContain(secret);
      const authBody = JSON.parse(authText) as ErrorEnvelopeShape;
      expect(authBody.error.code).toBe('provider_auth');
      expect(authBody.error.message).toContain('认证失败');

      await writeProviderModels(t.server, {
        name: 'ServerDown',
        baseUrl: 'https://server.test/v1',
        apiKey: secret,
      });
      const serverError = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'ServerDown' },
      });
      expect(serverError.status).toBe(502);
      const serverBody = await jsonOf<ErrorEnvelopeShape>(serverError);
      expect(serverBody.error.code).toBe('provider_error');
      expect(serverBody.error.message).toContain('服务端');

      await writeProviderModels(t.server, {
        name: 'Malformed',
        baseUrl: 'https://malformed.test/v1',
        apiKey: secret,
      });
      const malformed = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Malformed' },
      });
      expect(malformed.status).toBe(502);
      const malformedBody = await jsonOf<ErrorEnvelopeShape>(malformed);
      expect(malformedBody.error.code).toBe('provider_error');
      expect(malformedBody.error.message).toContain('JSON');

      await writeProviderModels(t.server, {
        name: 'Slow',
        baseUrl: 'https://timeout.test/v1',
        apiKey: secret,
      });
      const timeout = await api(t.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'Slow' },
      });
      expect(timeout.status).toBe(502);
      const timeoutBody = await jsonOf<ErrorEnvelopeShape>(timeout);
      expect(timeoutBody.error.code).toBe('provider_timeout');
      expect(timeoutBody.error.message).toContain('超时');
    } finally {
      await t.cleanup();
    }
  });

  it('supports env-fallback providers and Environment/<model> refs, reporting missing_key', async () => {
    const upstream = fakeFetch(() =>
      jsonResponse({ data: [{ id: 'deepseek-flash' }, { id: 'deepseek-chat' }, { id: 'deepseek-chat' }] }),
    );
    const missing = await createTestServer({ extraOptions: { fetch: upstream.fetch } });
    try {
      const response = await api(missing.server, '/api/config/provider-models', {
        method: 'POST',
        json: { provider: 'DeepSeek' },
      });
      expect(response.status).toBe(422);
      const body = await jsonOf<ErrorEnvelopeShape>(response);
      expect(body.error.code).toBe('missing_key');
      expect(body.error.message).toContain('API key');
      expect(upstream.requests).toHaveLength(0);
    } finally {
      await missing.cleanup();
    }

    const fallback = await createTestServer({
      extraOptions: {
        fetch: upstream.fetch,
        env: { CRA2_DEEPSEEK_API_KEY: 'sk-env-fallback-key-1234' },
      },
    });
    try {
      const response = await api(fallback.server, '/api/config/provider-models', {
        method: 'POST',
        json: { modelRef: 'Environment/deepseek-flash' },
      });
      expect(response.status).toBe(200);
      expect(await jsonOf(response)).toEqual({
        provider: 'Environment',
        models: ['deepseek-chat', 'deepseek-flash'],
      });
      expect(upstream.requests).toHaveLength(1);
      expect(upstream.requests[0]).toEqual({
        url: 'https://api.deepseek.com/models',
        method: 'GET',
        authorization: 'Bearer sk-env-fallback-key-1234',
      });
    } finally {
      await fallback.cleanup();
    }
  });

  it('requires authentication like every /api route', async () => {
    const t = await createTestServer();
    try {
      const response = await t.server.fetch(
        new Request('http://127.0.0.1/api/config/provider-models', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ provider: 'Test' }),
        }),
      );
      expect(response.status).toBe(401);
    } finally {
      await t.cleanup();
    }
  });
});
