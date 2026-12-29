import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  PROVIDER_PRESETS,
  createConfigService,
  createModel,
  findPreset,
  findPresetModel,
} from '../src/index.js';

interface CapturedRequest {
  url: string;
  body: Record<string, unknown>;
}

function fakeFetch(handler: () => Response): { fetch: typeof fetch; requests: CapturedRequest[] } {
  const requests: CapturedRequest[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url =
      typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    let body: Record<string, unknown> = {};
    if (typeof init?.body === 'string') {
      body = JSON.parse(init.body) as Record<string, unknown>;
    }
    requests.push({ url, body });
    return handler();
  };
  return { fetch: impl as typeof fetch, requests };
}

function completionResponse(): Response {
  return new Response(
    JSON.stringify({
      id: 'chatcmpl-preset',
      object: 'chat.completion',
      created: 1_700_000_000,
      model: 'preset-model',
      choices: [{ index: 0, message: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' }],
    }),
    { status: 200, headers: { 'content-type': 'application/json' } },
  );
}

interface PresetRepresentative {
  presetId: string;
  model: string;
  /** Effective thinking selector resolved for a string-shorthand entry. */
  thinking: string | undefined;
  expectedBodyFields: Record<string, unknown>;
  forbiddenBodyFields: string[];
  contextWindow: number;
  maxOutputTokens: number;
}

/**
 * One representative model per built-in preset (all 9). Assertions below lock
 * preset thinking/temperature/max_tokens/context_window behavior end to end
 * (config resolution -> ChatOpenAI request body, fake HTTP only).
 */
const REPRESENTATIVES: readonly PresetRepresentative[] = [
  {
    presetId: 'deepseek',
    model: 'deepseek-flash',
    thinking: 'off',
    expectedBodyFields: { thinking: { type: 'disabled' } },
    forbiddenBodyFields: ['reasoning_effort', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_048_576,
    maxOutputTokens: 393_216,
  },
  {
    presetId: 'kimi',
    model: 'kimi-k3',
    thinking: 'high',
    expectedBodyFields: { reasoning_effort: 'high' },
    forbiddenBodyFields: ['thinking', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_048_576,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'openai',
    model: 'gpt-5',
    thinking: 'none',
    expectedBodyFields: { reasoning_effort: 'none' },
    forbiddenBodyFields: ['thinking', 'enable_thinking', 'thinking_budget'],
    contextWindow: 400_000,
    maxOutputTokens: 128_000,
  },
  {
    presetId: 'dashscope',
    model: 'qwen3.8-max',
    thinking: 'enable-off',
    expectedBodyFields: { enable_thinking: false },
    forbiddenBodyFields: ['thinking', 'reasoning_effort', 'thinking_budget'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'zai-coding',
    model: 'glm-5.3',
    thinking: undefined,
    expectedBodyFields: {},
    forbiddenBodyFields: ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'zai-api',
    model: 'glm-5.3',
    thinking: undefined,
    expectedBodyFields: {},
    forbiddenBodyFields: ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'bigmodel-coding',
    model: 'glm-5.3',
    thinking: undefined,
    expectedBodyFields: {},
    forbiddenBodyFields: ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'bigmodel-api',
    model: 'glm-5.3',
    thinking: undefined,
    expectedBodyFields: {},
    forbiddenBodyFields: ['thinking', 'reasoning_effort', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_000_000,
    maxOutputTokens: 131_072,
  },
  {
    presetId: 'openrouter',
    model: 'openai/gpt-6-astra',
    thinking: 'low',
    expectedBodyFields: { reasoning_effort: 'low' },
    forbiddenBodyFields: ['thinking', 'enable_thinking', 'thinking_budget'],
    contextWindow: 1_050_000,
    maxOutputTokens: 128_000,
  },
];

function makePresetService(presetName: string, model: string) {
  const appHome = mkdtempSync(path.join(os.tmpdir(), 'cra2-preset-regression-'));
  const service = createConfigService({ appHome, env: {}, homeDir: appHome });
  const ref = `${presetName}/${model}`;
  service.writeModels({
    default: ref,
    providers: [
      {
        name: presetName,
        base_url: findPreset(presetName)?.base_url ?? 'https://example.test/v1',
        api_key: 'sk-test-preset-regression-1234',
        // String shorthand intentionally inherits preset thinking/metadata hints.
        models: [model],
      },
    ],
  });
  return {
    service,
    ref,
    cleanup: () => rmSync(appHome, { recursive: true, force: true }),
  };
}

describe('built-in preset parameter regression (all 9 presets)', () => {
  it('covers exactly the built-in preset ids', () => {
    expect(REPRESENTATIVES.map((row) => row.presetId).sort()).toEqual(
      PROVIDER_PRESETS.map((preset) => preset.id).sort(),
    );
  });

  it.each(REPRESENTATIVES)(
    '$presetId/$model resolves preset metadata and sends the expected request body',
    async (row) => {
      const preset = findPreset(row.presetId);
      expect(preset).toBeDefined();
      const presetModel = findPresetModel(row.presetId, row.model);
      expect(presetModel).toBeDefined();
      expect(presetModel?.context_window).toBe(row.contextWindow);
      expect(presetModel?.max_output_tokens).toBe(row.maxOutputTokens);
      expect(presetModel?.thinking?.selected).toBe(row.thinking);

      const { service, ref, cleanup } = makePresetService(preset!.name, row.model);
      try {
        const resolved = service.resolveModel({ modelRef: ref });
        expect(resolved).not.toBeNull();
        expect(resolved?.modelRef).toBe(ref);
        expect(resolved?.thinking).toBe(row.thinking);
        // Every representative is a reasoning/thinking model, so temperature is omitted.
        expect(resolved?.reasoning).toBe(true);
        expect(resolved?.temperature).toBeUndefined();
        expect(resolved?.contextWindow).toBe(row.contextWindow);
        expect(resolved?.maxOutputTokens).toBe(row.maxOutputTokens);
        expect(service.getModelContextWindow(ref)).toBe(row.contextWindow);
        expect(service.getModelBudget(ref)).toBe(row.contextWindow);

        const fake = fakeFetch(completionResponse);
        await createModel(resolved!, { fetch: fake.fetch }).invoke([
          { role: 'user', content: 'ping' },
        ]);
        expect(fake.requests).toHaveLength(1);
        const body = fake.requests[0]!.body;
        expect(body.model).toBe(row.model);
        expect('temperature' in body, `${row.presetId}: temperature must be omitted`).toBe(false);
        expect(body.temperature).toBeUndefined();
        expect(
          body.max_tokens ?? body.max_completion_tokens,
          `${row.presetId}: max_output_tokens becomes the default max_tokens cap`,
        ).toBe(row.maxOutputTokens);
        for (const [key, value] of Object.entries(row.expectedBodyFields)) {
          expect(body[key], `${row.presetId}: ${key}`).toEqual(value);
        }
        for (const key of row.forbiddenBodyFields) {
          expect(key in body, `${row.presetId}: must not send ${key}`).toBe(false);
        }
        expect('extra_body' in body).toBe(false);
      } finally {
        cleanup();
      }
    },
  );

  it('honors explicit per-model temperature and metadata overrides on a preset provider', async () => {
    const appHome = mkdtempSync(path.join(os.tmpdir(), 'cra2-preset-override-'));
    try {
      const service = createConfigService({ appHome, env: {}, homeDir: appHome });
      service.writeModels({
        default: 'DeepSeek/deepseek-flash',
        providers: [
          {
            name: 'DeepSeek',
            base_url: 'https://api.deepseek.com',
            api_key: 'sk-test-preset-override-1234',
            models: [
              {
                name: 'deepseek-flash',
                temperature: 0.6,
                thinking: { selected: 'high', levels: ['off', 'high'] },
                context_window: 200_000,
                max_output_tokens: 4_096,
              },
            ],
          },
        ],
      });
      const resolved = service.resolveModel({ modelRef: 'DeepSeek/deepseek-flash' });
      expect(resolved).not.toBeNull();
      expect(resolved?.reasoning).toBe(true);
      expect(resolved?.temperature).toBe(0.6);
      expect(resolved?.thinking).toBe('high');
      expect(resolved?.contextWindow).toBe(200_000);
      expect(resolved?.maxOutputTokens).toBe(4_096);
      expect(service.getModelBudget('DeepSeek/deepseek-flash')).toBe(200_000);

      const fake = fakeFetch(completionResponse);
      await createModel(resolved!, { fetch: fake.fetch }).invoke([
        { role: 'user', content: 'ping' },
      ]);
      const body = fake.requests[0]!.body;
      expect(body.temperature).toBe(0.6);
      expect(body.reasoning_effort).toBe('high');
      expect(body.max_tokens ?? body.max_completion_tokens).toBe(4_096);
      expect('thinking' in body).toBe(false);
    } finally {
      rmSync(appHome, { recursive: true, force: true });
    }
  });
});
