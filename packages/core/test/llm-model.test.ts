import { mkdtempSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  LLMError,
  createConfigService,
  createModel,
  probe,
  type ChatStreamEvent,
  type LlmClientOptions,
  type ResolvedModel,
} from '../src/index.js';

interface CapturedRequest {
  url: string;
  method: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function fakeFetch(
  handler: (request: CapturedRequest, index: number) => Response | Promise<Response>,
): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const method = init?.method ?? (input instanceof Request ? input.method : 'GET');
    const rawBody = init?.body;
    let bodyText = '';
    if (typeof rawBody === 'string') {
      bodyText = rawBody;
    } else if (rawBody instanceof Uint8Array) {
      bodyText = new TextDecoder().decode(rawBody);
    } else if (rawBody instanceof ArrayBuffer) {
      bodyText = new TextDecoder().decode(rawBody);
    }
    let body: Record<string, unknown> = {};
    try {
      body = bodyText === '' ? {} : (JSON.parse(bodyText) as Record<string, unknown>);
    } catch {
      body = { raw: bodyText };
    }
    const headerRecord: Record<string, string> = {};
    new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined)).forEach(
      (value, key) => {
        headerRecord[key] = value;
      },
    );
    const captured: CapturedRequest = { url, method, headers: headerRecord, body };
    requests.push(captured);
    return handler(captured, requests.length - 1);
  };
  return { fetch: impl as typeof fetch, requests };
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

function completionResponse(content: string, usage?: Record<string, unknown>): Response {
  return jsonResponse({
    id: 'chatcmpl-test',
    object: 'chat.completion',
    created: 1_700_000_000,
    model: 'test-model',
    choices: [
      { index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' },
    ],
    ...(usage !== undefined ? { usage } : {}),
  });
}

function errorResponse(status: number, message: string): Response {
  return jsonResponse(
    { error: { message, type: 'invalid_request_error', code: null, param: null } },
    status,
  );
}

function sseChunk(payload: unknown): string {
  return `data: ${JSON.stringify(payload)}\n\n`;
}

function streamResponse(chunks: string[]): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) {
        controller.enqueue(encoder.encode(chunk));
      }
      controller.close();
    },
  });
  return new Response(stream, {
    status: 200,
    headers: { 'content-type': 'text/event-stream' },
  });
}

function baseResolved(overrides: Partial<ResolvedModel> = {}): ResolvedModel {
  return {
    provider: 'Test',
    model: 'test-model',
    modelRef: 'Test/test-model',
    baseUrl: 'https://fake.test/v1',
    apiKey: 'sk-fake-key-1234',
    reasoning: false,
    keySource: 'inline',
    ...overrides,
  };
}

const basicMessages = [
  { role: 'system' as const, content: 'You are a reviewer.' },
  { role: 'user' as const, content: 'hello' },
];

describe('createModel request body (fake HTTP)', () => {
  it('sends temperature 0.2 for non-reasoning models and parses usage', async () => {
    const captured = fakeFetch(() =>
      completionResponse('world', {
        prompt_tokens: 1000,
        completion_tokens: 200,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens_details: { reasoning_tokens: 50 },
      }),
    );
    const model = createModel(baseResolved(), { fetch: captured.fetch });
    const result = await model.invoke(basicMessages);
    expect(captured.requests).toHaveLength(1);
    const request = captured.requests[0]!;
    expect(request.url).toBe('https://fake.test/v1/chat/completions');
    expect(request.method).toBe('POST');
    expect(request.headers['authorization']).toBe('Bearer sk-fake-key-1234');
    expect(request.body.model).toBe('test-model');
    expect(request.body.temperature).toBe(0.2);
    expect(request.body.stream).toBe(false);
    expect(request.body.messages).toEqual([
      { role: 'system', content: 'You are a reviewer.' },
      { role: 'user', content: 'hello' },
    ]);
    expect('thinking' in request.body).toBe(false);
    expect('reasoning_effort' in request.body).toBe(false);
    expect('extra_body' in request.body).toBe(false);

    expect(result.content).toBe('world');
    expect(result.finishReason).toBe('stop');
    expect(result.usage).toMatchObject({
      inputTokens: 1000,
      outputTokens: 200,
      cachedTokens: 400,
      reasoningTokens: 50,
      cacheHitRate: 0.4,
    });
  });

  it('uses resolved maxOutputTokens as the default output cap and lets options override it', async () => {
    const defaulted = fakeFetch(() => completionResponse('ok'));
    const model = createModel(baseResolved({ maxOutputTokens: 4096 }), { fetch: defaulted.fetch });
    await model.invoke(basicMessages);
    const body = defaulted.requests[0]!.body;
    expect(body.max_tokens ?? body.max_completion_tokens).toBe(4096);

    const overridden = fakeFetch(() => completionResponse('ok'));
    const modelWithOption = createModel(baseResolved({ maxOutputTokens: 4096 }), {
      fetch: overridden.fetch,
      maxTokens: 512,
    });
    await modelWithOption.invoke(basicMessages);
    const overriddenBody = overridden.requests[0]!.body;
    expect(overriddenBody.max_tokens ?? overriddenBody.max_completion_tokens).toBe(512);

    const probing = fakeFetch(() => completionResponse('pong'));
    const result = await probe(baseResolved({ reasoning: true, maxOutputTokens: 4096 }), {
      fetch: probing.fetch,
    });
    expect(result.status).toBe('ok');
    const probeBody = probing.requests[0]!.body;
    expect(probeBody.max_tokens).toBeUndefined();
    expect(probeBody.max_completion_tokens).toBeUndefined();
  });

  it('omits temperature for reasoning models unless a per-model override exists', async () => {
    const noOverride = fakeFetch(() => completionResponse('ok'));
    const reasoningModel = createModel(
      baseResolved({
        provider: 'OpenAI',
        model: 'gpt-5',
        modelRef: 'OpenAI/gpt-5',
        reasoning: true,
        thinking: 'high',
      }),
      { fetch: noOverride.fetch },
    );
    await reasoningModel.invoke(basicMessages);
    const body = noOverride.requests[0]!.body;
    expect('temperature' in body).toBe(false);
    expect(body.temperature).toBeUndefined();
    expect(body.reasoning_effort).toBe('high');

    const withOverride = fakeFetch(() => completionResponse('ok'));
    const overrideModel = createModel(
      baseResolved({ reasoning: true, temperature: 0.7, thinking: 'high' }),
      { fetch: withOverride.fetch },
    );
    await overrideModel.invoke(basicMessages);
    expect(withOverride.requests[0]!.body.temperature).toBe(0.7);
    expect(withOverride.requests[0]!.body.reasoning_effort).toBe('high');
  });

  it('maps thinking levels to top-level request-body fields', async () => {
    const cases: Array<{
      level: string;
      model?: string;
      reasoning?: boolean;
      expected: Record<string, unknown>;
      forbidden?: string[];
    }> = [
      { level: 'off', reasoning: true, expected: { thinking: { type: 'disabled' } } },
      { level: 'disabled', reasoning: true, expected: { thinking: { type: 'disabled' } } },
      { level: 'on', reasoning: true, expected: { thinking: { type: 'enabled' } } },
      { level: 'none', model: 'gpt-5', reasoning: true, expected: { reasoning_effort: 'none' } },
      { level: 'high', reasoning: true, expected: { reasoning_effort: 'high' } },
      {
        level: 'max',
        reasoning: true,
        expected: { reasoning_effort: 'high', thinking: { type: 'enabled' } },
      },
      { level: 'enable-off', expected: { enable_thinking: false } },
      { level: 'enabled', expected: { enable_thinking: true } },
      { level: 'budget:2048', expected: { thinking_budget: 2048 } },
      { level: 'analysis', expected: { analysis: true } },
    ];
    for (const testCase of cases) {
      const fake = fakeFetch(() => completionResponse('ok'));
      const model = createModel(
        baseResolved({
          ...(testCase.model !== undefined ? { model: testCase.model } : {}),
          ...(testCase.reasoning !== undefined ? { reasoning: testCase.reasoning } : {}),
          thinking: testCase.level,
        }),
        { fetch: fake.fetch },
      );
      await model.invoke([{ role: 'user', content: 'hi' }]);
      const body = fake.requests[0]!.body;
      for (const [key, value] of Object.entries(testCase.expected)) {
        expect(body[key], `${testCase.level} -> ${key}`).toEqual(value);
      }
      expect('extra_body' in body, `${testCase.level} must not wrap in extra_body`).toBe(false);
    }
  });

  it('fails fast on 401 without retrying and masks the API key', async () => {
    const fake = fakeFetch(() =>
      errorResponse(401, 'Incorrect API key provided: sk-fake-key-1234'),
    );
    const model = createModel(baseResolved(), { fetch: fake.fetch });
    await expect(model.invoke(basicMessages)).rejects.toMatchObject({
      name: 'LLMError',
      code: 'auth',
      retryable: false,
      status: 401,
    });
    expect(fake.requests).toHaveLength(1);
    await model.invoke(basicMessages).catch((error: unknown) => {
      expect(error).toBeInstanceOf(LLMError);
      const message = (error as LLMError).message;
      expect(message).not.toContain('sk-fake-key-1234');
      expect(message).toContain('认证失败');
    });
  });

  it('surfaces 429 as retryable and retries 5xx according to maxRetries', async () => {
    const rateLimited = fakeFetch(() => errorResponse(429, 'rate limited'));
    const limitedModel = createModel(baseResolved(), { fetch: rateLimited.fetch, maxRetries: 0 });
    await expect(limitedModel.invoke(basicMessages)).rejects.toMatchObject({
      code: 'rate_limit',
      retryable: true,
      status: 429,
    });
    expect(rateLimited.requests).toHaveLength(1);

    const flaky = fakeFetch((_request, index) =>
      index === 0 ? errorResponse(500, 'server exploded') : completionResponse('recovered'),
    );
    const retryModel = createModel(baseResolved(), { fetch: flaky.fetch, maxRetries: 1 });
    const result = await retryModel.invoke(basicMessages);
    expect(result.content).toBe('recovered');
    expect(flaky.requests).toHaveLength(2);
  });

  it('streams text/reasoning deltas and parses final streaming usage', async () => {
    const fake = fakeFetch(() =>
      streamResponse([
        sseChunk({
          id: 'chatcmpl-s',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          choices: [{ index: 0, delta: { role: 'assistant', reasoning_content: 'think-' }, finish_reason: null }],
        }),
        sseChunk({
          id: 'chatcmpl-s',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          choices: [{ index: 0, delta: { content: 'hel' }, finish_reason: null }],
        }),
        sseChunk({
          id: 'chatcmpl-s',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          choices: [{ index: 0, delta: { content: 'lo' }, finish_reason: 'stop' }],
        }),
        sseChunk({
          id: 'chatcmpl-s',
          object: 'chat.completion.chunk',
          created: 1,
          model: 'test-model',
          choices: [],
          usage: {
            prompt_tokens: 200,
            completion_tokens: 30,
            prompt_cache_hit_tokens: 120,
          },
        }),
        'data: [DONE]\n\n',
      ]),
    );
    const model = createModel(baseResolved(), { fetch: fake.fetch });
    const events: ChatStreamEvent[] = [];
    for await (const event of model.stream([{ role: 'user', content: 'stream please' }])) {
      events.push(event);
    }
    const body = fake.requests[0]!.body;
    expect(body.stream).toBe(true);
    expect(body.stream_options).toEqual({ include_usage: true });
    expect(body.temperature).toBe(0.2);

    const text = events
      .filter((event): event is Extract<ChatStreamEvent, { type: 'text' }> => event.type === 'text')
      .map((event) => event.delta)
      .join('');
    const reasoning = events
      .filter((event): event is Extract<ChatStreamEvent, { type: 'reasoning' }> => event.type === 'reasoning')
      .map((event) => event.delta)
      .join('');
    expect(text).toBe('hello');
    expect(reasoning).toBe('think-');

    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.content).toBe('hello');
      expect(done.response.reasoning).toBe('think-');
      expect(done.response.usage).toMatchObject({
        inputTokens: 200,
        outputTokens: 30,
        cachedTokens: 120,
        cacheHitRate: 0.6,
      });
    }
  });

  it('aggregates tool_calls chunks in streaming responses', async () => {
    const base = {
      id: 'chatcmpl-t',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test-model',
    };
    const fake = fakeFetch(() =>
      streamResponse([
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: {
                role: 'assistant',
                tool_calls: [
                  {
                    index: 0,
                    id: 'call_1',
                    type: 'function',
                    function: { name: 'get_weather', arguments: '' },
                  },
                ],
              },
              finish_reason: null,
            },
          ],
        }),
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '{"city":' } }] },
              finish_reason: null,
            },
          ],
        }),
        sseChunk({
          ...base,
          choices: [
            {
              index: 0,
              delta: { tool_calls: [{ index: 0, function: { arguments: '"Paris"}' } }] },
              finish_reason: 'tool_calls',
            },
          ],
        }),
        sseChunk({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5 } }),
        'data: [DONE]\n\n',
      ]),
    );
    const model = createModel(baseResolved(), { fetch: fake.fetch });
    const events: ChatStreamEvent[] = [];
    for await (const event of model.stream([{ role: 'user', content: 'weather?' }])) {
      events.push(event);
    }
    const done = events.at(-1);
    expect(done?.type).toBe('done');
    if (done?.type === 'done') {
      expect(done.response.toolCalls).toEqual([
        { id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' },
      ]);
      expect(done.response.finishReason).toBe('tool_calls');
    }
  });

  it('does not retry when a stream breaks after emitting deltas', async () => {
    const encoder = new TextEncoder();
    const first = sseChunk({
      id: 'chatcmpl-b',
      object: 'chat.completion.chunk',
      created: 1,
      model: 'test-model',
      choices: [{ index: 0, delta: { content: 'partial' }, finish_reason: null }],
    });
    const fake = fakeFetch(() => {
      let step = 0;
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          if (step === 0) {
            step = 1;
            controller.enqueue(encoder.encode(first));
          } else {
            controller.error(new Error('socket hang up'));
          }
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const model = createModel(baseResolved(), { fetch: fake.fetch });
    const deltas: string[] = [];
    let failure: unknown;
    try {
      for await (const event of model.stream([{ role: 'user', content: 'hi' }])) {
        if (event.type === 'text') {
          deltas.push(event.delta);
        }
      }
    } catch (error) {
      failure = error;
    }
    expect(deltas.join('')).toContain('partial');
    expect(failure).toBeInstanceOf(LLMError);
    expect((failure as LLMError).code).toBe('stream_interrupted');
    expect((failure as LLMError).retryable).toBe(false);
    expect(fake.requests).toHaveLength(1);
  });

  it('end-to-end preset resolution drives thinking request fields (Kimi k2.6/k3, Z.ai always-on)', async () => {
    const appHome = mkdtempSync(path.join(os.tmpdir(), 'cra2-llm-presets-'));
    const service = createConfigService({ appHome, env: {}, homeDir: appHome });
    service.writeModels({
      default: 'Kimi/kimi-k2.6',
      providers: [
        {
          name: 'Kimi',
          base_url: 'https://api.moonshot.cn/v1',
          api_key: 'sk-kimi-fake',
          models: ['kimi-k2.6', 'kimi-k3'],
        },
        {
          name: 'Z.ai Coding',
          base_url: 'https://api.z.ai/api/coding/paas/v4',
          api_key: 'sk-zai-fake',
          models: ['glm-5.3'],
        },
      ],
    });

    const k26 = service.resolveModel({ modelRef: 'Kimi/kimi-k2.6' });
    expect(k26?.thinking).toBe('off');
    expect(k26?.reasoning).toBe(true);
    const fake26 = fakeFetch(() => completionResponse('ok'));
    await createModel(k26!, { fetch: fake26.fetch }).invoke([{ role: 'user', content: 'hi' }]);
    expect(fake26.requests[0]!.body.thinking).toEqual({ type: 'disabled' });
    expect('temperature' in fake26.requests[0]!.body).toBe(false);

    const k3 = service.resolveModel({ modelRef: 'Kimi/kimi-k3' });
    expect(k3?.thinking).toBe('high');
    expect(k3?.reasoning).toBe(true);
    const fakeK3 = fakeFetch(() => completionResponse('ok'));
    await createModel(k3!, { fetch: fakeK3.fetch }).invoke([{ role: 'user', content: 'hi' }]);
    expect(fakeK3.requests[0]!.body.reasoning_effort).toBe('high');
    expect('thinking' in fakeK3.requests[0]!.body).toBe(false);
    expect('temperature' in fakeK3.requests[0]!.body).toBe(false);

    const zai = service.resolveModel({ modelRef: 'Z.ai Coding/glm-5.3' });
    expect(zai?.thinking).toBeUndefined();
    expect(zai?.reasoning).toBe(true);
    const fakeZai = fakeFetch(() => completionResponse('ok'));
    await createModel(zai!, { fetch: fakeZai.fetch }).invoke([{ role: 'user', content: 'hi' }]);
    expect('thinking' in fakeZai.requests[0]!.body).toBe(false);
    expect('reasoning_effort' in fakeZai.requests[0]!.body).toBe(false);
    expect('enable_thinking' in fakeZai.requests[0]!.body).toBe(false);
    expect('temperature' in fakeZai.requests[0]!.body).toBe(false);
  });

  it('treats a stream error before the first delta as a non-retryable interruption', async () => {
    const fake = fakeFetch(() => {
      const stream = new ReadableStream<Uint8Array>({
        pull(controller) {
          controller.error(new Error('connection reset'));
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream' },
      });
    });
    const model = createModel(baseResolved(), { fetch: fake.fetch });
    let failure: unknown;
    try {
      for await (const _event of model.stream([{ role: 'user', content: 'hi' }])) {
        // no chunks expected before the failure
      }
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(LLMError);
    expect((failure as LLMError).code).toBe('stream_interrupted');
    expect((failure as LLMError).retryable).toBe(false);
    expect(fake.requests).toHaveLength(1);
  });

  it('rejects blank or non-http base URLs before constructing a client', () => {
    const fake = fakeFetch(() => completionResponse('unexpected'));
    for (const baseUrl of ['', '   ', 'ftp://fake.test/v1', 'not a url']) {
      let failure: unknown;
      try {
        createModel(baseResolved({ baseUrl }), { fetch: fake.fetch });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(LLMError);
      expect((failure as LLMError).code).toBe('config');
      expect((failure as LLMError).retryable).toBe(false);
    }
    expect(fake.requests).toHaveLength(0);
  });

  it('rejects missing API keys before any network call', async () => {
    const fake = fakeFetch(() => completionResponse('unexpected'));
    expect(() => createModel(baseResolved({ apiKey: '  ' }), { fetch: fake.fetch })).toThrowError(
      LLMError,
    );
    expect(fake.requests).toHaveLength(0);
  });

  it('rejects invalid thinking levels at construction time', () => {
    expect(() =>
      createModel(baseResolved({ thinking: 'budget:0' }), { fetch: fakeFetch(() => completionResponse('x')).fetch }),
    ).toThrowError(/思考挡位/);
  });

  it('binds tool definitions and round-trips assistant/tool messages', async () => {
    const fake = fakeFetch(() =>
      jsonResponse({
        id: 'chatcmpl-tools',
        object: 'chat.completion',
        created: 1_700_000_000,
        model: 'test-model',
        choices: [
          {
            index: 0,
            message: {
              role: 'assistant',
              content: null,
              tool_calls: [
                {
                  id: 'call_next',
                  type: 'function',
                  function: { name: 'read_file', arguments: '{"path":"b.ts"}' },
                },
              ],
            },
            finish_reason: 'tool_calls',
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 8 },
      }),
    );
    const model = createModel(baseResolved(), { fetch: fake.fetch, maxRetries: 0 });
    const response = await model.invoke(
      [
        { role: 'system', content: 'sys' },
        { role: 'user', content: 'read a' },
        {
          role: 'assistant',
          content: '',
          toolCalls: [{ id: 'call_prev', name: 'read_file', arguments: '{"path":"a.ts"}' }],
        },
        { role: 'tool', content: 'content of a', toolCallId: 'call_prev', name: 'read_file' },
      ],
      {
        tools: [
          {
            name: 'read_file',
            description: 'read file',
            parameters: {
              type: 'object',
              properties: { path: { type: 'string' } },
              required: ['path'],
              additionalProperties: false,
            },
          },
        ],
        toolChoice: 'auto',
      },
    );
    expect(response.toolCalls?.[0]).toMatchObject({
      id: 'call_next',
      name: 'read_file',
      arguments: '{"path":"b.ts"}',
    });
    const body = fake.requests[0]!.body;
    expect(body.tools).toEqual([
      {
        type: 'function',
        function: {
          name: 'read_file',
          description: 'read file',
          parameters: {
            type: 'object',
            properties: { path: { type: 'string' } },
            required: ['path'],
            additionalProperties: false,
          },
        },
      },
    ]);
    expect(body.tool_choice).toBe('auto');
    const sentMessages = body.messages as Array<Record<string, unknown>>;
    const assistant = sentMessages.find((message) => message.role === 'assistant');
    expect(assistant?.tool_calls).toEqual([
      {
        id: 'call_prev',
        type: 'function',
        function: { name: 'read_file', arguments: '{"path":"a.ts"}' },
      },
    ]);
    const toolMessage = sentMessages.find((message) => message.role === 'tool');
    expect(toolMessage).toMatchObject({ tool_call_id: 'call_prev', content: 'content of a' });
  });
});

describe('probe', () => {
  it('sends a minimal max_tokens=1 request and reports ok', async () => {
    const fake = fakeFetch(() => completionResponse('pong'));
    const result = await probe(baseResolved(), { fetch: fake.fetch });
    expect(result).toEqual({
      status: 'ok',
      detail: '',
      model: 'test-model',
      modelRef: 'Test/test-model',
    });
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]!.body.max_tokens).toBe(1);
    expect(fake.requests[0]!.body.temperature).toBe(0.2);
    expect(fake.requests[0]!.body.messages).toEqual([{ role: 'user', content: 'ping' }]);
  });

  it('omits max_tokens for reasoning models to avoid 400s during probing', async () => {
    const fake = fakeFetch(() => completionResponse('pong'));
    const result = await probe(
      baseResolved({
        provider: 'OpenAI',
        model: 'gpt-5',
        modelRef: 'OpenAI/gpt-5',
        reasoning: true,
        thinking: 'none',
      }),
      { fetch: fake.fetch },
    );
    expect(result.status).toBe('ok');
    const body = fake.requests[0]!.body;
    expect('max_tokens' in body).toBe(false);
    expect('max_completion_tokens' in body).toBe(false);
    expect(body.reasoning_effort).toBe('none');
    expect('temperature' in body).toBe(false);
  });

  it('classifies auth failures without retrying and masks keys', async () => {
    const fake = fakeFetch(() => errorResponse(401, 'bad key sk-fake-key-1234'));
    const result = await probe(baseResolved(), { fetch: fake.fetch });
    expect(result.status).toBe('auth');
    expect(result.detail).toContain('认证失败');
    expect(result.detail).not.toContain('sk-fake-key-1234');
    expect(fake.requests).toHaveLength(1);
  });

  it('classifies server/network/timeout failures as error/timeout', async () => {
    const server = fakeFetch(() => errorResponse(500, 'boom'));
    const serverResult = await probe(baseResolved(), { fetch: server.fetch });
    expect(serverResult.status).toBe('error');
    expect(serverResult.detail).toContain('服务端');
    expect(server.requests).toHaveLength(1);

    const network = fakeFetch(() => {
      throw Object.assign(new Error('fetch failed'), { code: 'ECONNREFUSED' });
    });
    const networkResult = await probe(baseResolved(), { fetch: network.fetch });
    expect(networkResult.status).toBe('timeout');
    expect(networkResult.detail.length).toBeGreaterThan(0);
    expect(network.requests).toHaveLength(1);

    const timeoutFetch = (async (_input: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal;
        if (signal?.aborted) {
          reject(new DOMException('This operation was aborted', 'AbortError'));
          return;
        }
        signal?.addEventListener('abort', () => {
          reject(new DOMException('This operation was aborted', 'AbortError'));
        });
      });
    }) as typeof fetch;
    const timeoutResult = await probe(baseResolved(), { fetch: timeoutFetch, timeoutMs: 30 });
    expect(timeoutResult.status).toBe('timeout');
  });

  it('returns an error for empty API keys without issuing a request', async () => {
    const fake = fakeFetch(() => completionResponse('unexpected'));
    const options: LlmClientOptions = { fetch: fake.fetch };
    const result = await probe(baseResolved({ apiKey: '' }), options);
    expect(result.status).toBe('error');
    expect(result.detail).toContain('API key');
    expect(fake.requests).toHaveLength(0);
  });
});
