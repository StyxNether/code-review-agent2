import { describe, expect, it } from 'vitest';
import {
  LLMError,
  listProviderModels,
  type ResolvedModel,
} from '../src/index.js';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
}

function fakeFetch(
  handler: (request: CapturedRequest, index: number) => Response | Promise<Response>,
): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach(
      (value, key) => {
        headers[key] = value;
      },
    );
    const captured: CapturedRequest = {
      url,
      method: init?.method ?? (input instanceof Request ? input.method : 'GET'),
      headers,
    };
    requests.push(captured);
    return handler(captured, requests.length - 1);
  };
  return { fetch: impl, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function connection(overrides: Partial<Pick<ResolvedModel, 'baseUrl' | 'apiKey'>> = {}): {
  baseUrl: string;
  apiKey: string;
} {
  return {
    baseUrl: 'https://fake.test/v1',
    apiKey: 'sk-fake-key-1234',
    ...overrides,
  };
}

async function providerError(promise: Promise<string[]>): Promise<LLMError> {
  try {
    await promise;
  } catch (error) {
    return error as LLMError;
  }
  throw new Error('expected listProviderModels to reject');
}

describe('listProviderModels (fake HTTP)', () => {
  it('fetches GET <base_url>/models with a Bearer key and normalizes model ids', async () => {
    const fake = fakeFetch(() =>
      jsonResponse({
        object: 'list',
        data: [
          { id: 'zeta-model', object: 'model' },
          { id: 'alpha-model', object: 'model' },
          { id: 'alpha-model' },
          { object: 'model' },
          { id: '' },
          { id: 42 },
          'beta-model',
          '  beta-model  ',
          null,
        ],
      }),
    );
    const models = await listProviderModels(connection(), { fetch: fake.fetch });
    expect(models).toEqual(['alpha-model', 'beta-model', 'zeta-model']);
    expect(fake.requests).toHaveLength(1);
    const request = fake.requests[0]!;
    expect(request.url).toBe('https://fake.test/v1/models');
    expect(request.method).toBe('GET');
    expect(request.headers['authorization']).toBe('Bearer sk-fake-key-1234');
    expect(request.headers['accept']).toBe('application/json');
  });

  it('joins /models correctly across base_url trailing slashes and /v1 paths', async () => {
    const cases: Array<[string, string]> = [
      ['https://api.deepseek.com', 'https://api.deepseek.com/models'],
      ['https://api.deepseek.com/', 'https://api.deepseek.com/models'],
      ['https://api.moonshot.cn/v1', 'https://api.moonshot.cn/v1/models'],
      ['https://api.moonshot.cn/v1/', 'https://api.moonshot.cn/v1/models'],
      ['https://api.openai.com/v1///', 'https://api.openai.com/v1/models'],
    ];
    for (const [baseUrl, expectedUrl] of cases) {
      const fake = fakeFetch(() => jsonResponse({ data: [{ id: 'm' }] }));
      const models = await listProviderModels(connection({ baseUrl }), { fetch: fake.fetch });
      expect(models).toEqual(['m']);
      expect(fake.requests[0]!.url).toBe(expectedUrl);
    }
  });

  it('accepts top-level arrays and empty listings without failing', async () => {
    const arrayFetch = fakeFetch(() => jsonResponse([{ id: 'm2' }, 'm1', { id: 'm2' }]));
    await expect(listProviderModels(connection(), { fetch: arrayFetch.fetch })).resolves.toEqual([
      'm1',
      'm2',
    ]);

    const emptyFetch = fakeFetch(() => jsonResponse({ data: [] }));
    await expect(listProviderModels(connection(), { fetch: emptyFetch.fetch })).resolves.toEqual([]);
  });

  it('rejects malformed responses with readable invalid_response errors and masks secrets', async () => {
    const nonJson = fakeFetch(
      () =>
        new Response('<html>not json sk-fake-key-1234</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        }),
    );
    await listProviderModels(connection(), { fetch: nonJson.fetch }).catch((error: unknown) => {
      expect(error).toBeInstanceOf(LLMError);
      const llmError = error as LLMError;
      expect(llmError.code).toBe('invalid_response');
      expect(llmError.retryable).toBe(false);
      expect(llmError.message).toContain('不是有效 JSON');
      expect(llmError.message).not.toContain('sk-fake-key-1234');
    });

    const wrongShape = fakeFetch(() => jsonResponse({ models: ['a'] }));
    await expect(
      listProviderModels(connection(), { fetch: wrongShape.fetch }),
    ).rejects.toMatchObject({
      name: 'LLMError',
      code: 'invalid_response',
      retryable: false,
      message: expect.stringContaining('无法解析') as unknown,
    });

    const scalar = fakeFetch(() => jsonResponse('nope'));
    await expect(
      listProviderModels(connection(), { fetch: scalar.fetch }),
    ).rejects.toMatchObject({ code: 'invalid_response' });

    const dataNotArray = fakeFetch(() => jsonResponse({ data: { id: 'a' } }));
    await expect(
      listProviderModels(connection(), { fetch: dataNotArray.fetch }),
    ).rejects.toMatchObject({ code: 'invalid_response' });
  });

  it('translates 401 into a non-retryable auth error and masks the key', async () => {
    const fake = fakeFetch(() =>
      jsonResponse(
        { error: { message: 'Incorrect API key provided: sk-fake-key-1234' } },
        401,
      ),
    );
    await expect(listProviderModels(connection(), { fetch: fake.fetch })).rejects.toMatchObject({
      name: 'LLMError',
      code: 'auth',
      status: 401,
      retryable: false,
    });
    const failure = await providerError(
      listProviderModels(connection(), { fetch: fake.fetch }),
    );
    expect(failure.message).toContain('认证失败');
    expect(failure.message).not.toContain('sk-fake-key-1234');

    const customKey = 'custom-secret-value-9999';
    const customFake = fakeFetch(() =>
      jsonResponse({ error: { message: `rejected key ${customKey}` } }, 403),
    );
    const customFailure = await providerError(
      listProviderModels(connection({ apiKey: customKey }), { fetch: customFake.fetch }),
    );
    expect(customFailure.code).toBe('auth');
    expect(customFailure.status).toBe(403);
    expect(customFailure.message).not.toContain(customKey);
  });

  it('classifies 5xx / 429 / network failures through the LLM error translator', async () => {
    const serverError = fakeFetch(() =>
      jsonResponse({ error: { message: 'upstream exploded sk-fake-key-1234' } }, 503),
    );
    const serverFailure = await providerError(
      listProviderModels(connection(), { fetch: serverError.fetch }),
    );
    expect(serverFailure).toMatchObject({
      code: 'server',
      status: 503,
      retryable: true,
    });
    expect(serverFailure.message).toContain('服务端');
    expect(serverFailure.message).not.toContain('sk-fake-key-1234');

    const rateLimited = fakeFetch(() => jsonResponse({ error: { message: 'slow down' } }, 429));
    await expect(
      listProviderModels(connection(), { fetch: rateLimited.fetch }),
    ).rejects.toMatchObject({ code: 'rate_limit', status: 429, retryable: true });

    const networkDown = fakeFetch(() => {
      throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
    });
    await expect(
      listProviderModels(connection(), { fetch: networkDown.fetch }),
    ).rejects.toMatchObject({ code: 'network', retryable: true });

    const plainTextError = fakeFetch(
      () => new Response('service unavailable sk-fake-key-1234', { status: 500 }),
    );
    const plainFailure = await providerError(
      listProviderModels(connection(), { fetch: plainTextError.fetch }),
    );
    expect(plainFailure.code).toBe('server');
    expect(plainFailure.message).toContain('service unavailable');
    expect(plainFailure.message).not.toContain('sk-fake-key-1234');
  });

  it('parses long error bodies before masking and never leaks key fragments at the truncation boundary', async () => {
    const longBody = JSON.stringify({
      error: {
        message: `Bad request for key sk-fake-key-1234: ${'x'.repeat(1500)}`,
      },
    });
    expect(longBody.length).toBeGreaterThan(1000);
    const longFetch = fakeFetch(
      () =>
        new Response(longBody, {
          status: 400,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const longFailure = await providerError(
      listProviderModels(connection(), { fetch: longFetch.fetch }),
    );
    expect(longFailure.code).toBe('invalid_request');
    expect(longFailure.message).toContain('Bad request for key sk-***');
    expect(longFailure.message).not.toContain('sk-fake-key-1234');
    expect(longFailure.message).not.toContain('{"error"');

    const customKey = 'custom-secret-boundary-9999';
    // Place the key so the old 1000-char body truncation cut through it.
    const prefixLength = '{"error":{"message":"'.length;
    const padding = 'A'.repeat(995 - prefixLength);
    const boundaryBody = JSON.stringify({
      error: { message: `${padding}${customKey}${'B'.repeat(600)}` },
    });
    const boundaryFetch = fakeFetch(
      () =>
        new Response(boundaryBody, {
          status: 500,
          headers: { 'content-type': 'application/json' },
        }),
    );
    const boundaryFailure = await providerError(
      listProviderModels(connection({ apiKey: customKey }), { fetch: boundaryFetch.fetch }),
    );
    expect(boundaryFailure.code).toBe('server');
    expect(boundaryFailure.message).not.toContain('{"error"');
    expect(boundaryFailure.message).not.toContain('custo');
    expect(boundaryFailure.message).not.toContain(customKey);
  });

  it('reports a timeout when reading a non-2xx error body is aborted', async () => {
    const slowErrorBodyFetch = ((_input: string | URL | Request, init?: RequestInit) =>
      Promise.resolve(
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              const fail = (): void => {
                controller.error(new DOMException('This operation was aborted', 'AbortError'));
              };
              const signal = init?.signal;
              if (signal?.aborted === true) {
                fail();
              } else {
                signal?.addEventListener('abort', fail, { once: true });
              }
            },
          }),
          { status: 401, headers: { 'content-type': 'application/json' } },
        ),
      )) as typeof fetch;
    const failure = await providerError(
      listProviderModels(connection(), { fetch: slowErrorBodyFetch, timeoutMs: 25 }),
    );
    expect(failure.code).toBe('timeout');
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain('超时');
  });

  it('aborts with a timeout error when the provider does not respond in time', async () => {
    let observedAbort = false;
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted === true) {
          observedAbort = true;
          reject(new DOMException('This operation was aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => {
          observedAbort = true;
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;
    const started = Date.now();
    const failure = await providerError(
      listProviderModels(connection(), {
        fetch: hangingFetch,
        timeoutMs: 25,
      }),
    );
    expect(failure).toBeInstanceOf(LLMError);
    expect(failure.code).toBe('timeout');
    expect(failure.retryable).toBe(true);
    expect(failure.message).toContain('超时');
    expect(observedAbort).toBe(true);
    expect(Date.now() - started).toBeLessThan(1000);
  });

  it('honors external cancellation before and during the request', async () => {
    const preAborted = new AbortController();
    preAborted.abort();
    const neverCalled = fakeFetch(() => jsonResponse({ data: [{ id: 'unexpected' }] }));
    await expect(
      listProviderModels(connection(), { fetch: neverCalled.fetch, signal: preAborted.signal }),
    ).rejects.toMatchObject({ code: 'aborted', retryable: false });
    expect(neverCalled.requests).toHaveLength(0);

    let observedAbort = false;
    const hangingFetch = ((_input: string | URL | Request, init?: RequestInit) => {
      return new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => {
          observedAbort = true;
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;
    const controller = new AbortController();
    const pending = listProviderModels(connection(), {
      fetch: hangingFetch,
      timeoutMs: 5_000,
      signal: controller.signal,
    });
    controller.abort();
    await expect(pending).rejects.toMatchObject({
      name: 'LLMError',
      code: 'aborted',
      retryable: false,
      message: expect.stringContaining('已取消') as unknown,
    });
    expect(observedAbort).toBe(true);
  });

  it('rejects blank API keys and invalid base URLs before any network call', async () => {
    const fake = fakeFetch(() => jsonResponse({ data: [{ id: 'unexpected' }] }));
    await expect(
      listProviderModels(connection({ apiKey: '   ' }), { fetch: fake.fetch }),
    ).rejects.toMatchObject({ code: 'config', retryable: false });
    await expect(
      listProviderModels(connection({ baseUrl: 'ftp://fake.test/v1' }), { fetch: fake.fetch }),
    ).rejects.toMatchObject({ code: 'config', retryable: false });
    await expect(
      listProviderModels(connection({ baseUrl: '   ' }), { fetch: fake.fetch }),
    ).rejects.toMatchObject({ code: 'config', retryable: false });
    expect(fake.requests).toHaveLength(0);
  });
});
