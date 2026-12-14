import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ModelRouterLanguageModel } from '../router.js';
import { MastraGateway } from './mastra.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function gateway(googleNative = false, settings: { catalogStatus?: number; keyPrefix?: string } = {}) {
  const requests: Array<{ path: string; body: Record<string, unknown>; lane?: string; headers: Headers }> = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      if (settings.catalogStatus) {
        res.writeHead(settings.catalogStatus).end(JSON.stringify({ error: 'Catalog unavailable' }));
        return;
      }
      res.end(
        JSON.stringify({
          data: [
            { id: 'google/gemini-3.8-flash', endpoints: googleNative ? ['chat', 'generateContent'] : ['chat'] },
            { id: 'openai/gpt-6.1-sol', endpoints: ['chat', 'responses'] },
            { id: 'mistralai/test-model', endpoints: ['chat'] },
            { id: 'x-ai/grok-4.5', endpoints: ['chat', 'responses'] },
            { id: 'anthropic/claude-sonnet-4-5', endpoints: ['chat', 'messages', 'responses'] },
            { id: 'deepseek/deepseek-v4-pro', endpoints: ['chat'] },
          ],
        }),
      );
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    requests.push({
      path: req.url!,
      body,
      lane: req.headers['x-test-lane'] as string | undefined,
      headers: new Headers(req.headers as Record<string, string>),
    });
    if (req.url === '/v1/responses') {
      const reasoning = {
        type: 'reasoning',
        id: 'rs-test',
        summary: [],
        content: [{ type: 'reasoning_text', text: 'Calculation.' }],
        encrypted_content: 'opaque-xai-state',
      };
      const message = {
        type: 'message',
        id: 'msg-test',
        role: 'assistant',
        status: 'completed',
        content: [{ type: 'output_text', text: '42', annotations: [] }],
      };
      const value = {
        id: 'response-test',
        object: 'response',
        model: body.model,
        status: 'completed',
        output: [reasoning, message],
        usage: { input_tokens: 3, output_tokens: 4 },
      };
      if (body.stream) {
        res.setHeader('content-type', 'text/event-stream');
        const values = [
          { type: 'response.created', response: { ...value, status: 'in_progress', output: [] } },
          { type: 'response.output_item.added', output_index: 0, item: reasoning },
          { type: 'response.output_item.done', output_index: 0, item: reasoning },
          { type: 'response.output_item.added', output_index: 1, item: { ...message, content: [] } },
          { type: 'response.output_text.delta', output_index: 1, content_index: 0, item_id: message.id, delta: '42' },
          { type: 'response.output_item.done', output_index: 1, item: message },
          { type: 'response.completed', response: value },
        ];
        res.end(values.map(value => `data: ${JSON.stringify(value)}\n\n`).join(''));
      } else res.end(JSON.stringify(value));
    } else if (req.url === '/v1/messages') {
      const value = {
        id: 'message-test',
        type: 'message',
        role: 'assistant',
        model: body.model,
        content: [{ type: 'text', text: 'Native Anthropic reply.' }],
        stop_reason: 'end_turn',
        stop_sequence: null,
        usage: { input_tokens: 3, output_tokens: 4 },
      };
      if (body.stream) {
        res.setHeader('content-type', 'text/event-stream');
        const frames = [
          {
            type: 'message_start',
            message: { ...value, content: [], stop_reason: null, usage: { input_tokens: 3, output_tokens: 0 } },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Native Anthropic reply.' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 4 },
          },
          { type: 'message_stop' },
        ];
        res.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
      } else res.end(JSON.stringify(value));
    } else if (req.url?.startsWith('/v1beta/')) {
      const value = {
        candidates: [
          {
            content: {
              role: 'model',
              parts:
                body.tools && !JSON.stringify(body.contents).includes('functionResponse')
                  ? [
                      {
                        functionCall: { name: 'lookup', args: { city: 'Paris' } },
                        thoughtSignature: 'google-signature',
                      },
                    ]
                  : [{ text: 'Native Google reply.' }],
            },
            finishReason: 'STOP',
          },
        ],
        usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 4, totalTokenCount: 7 },
        modelVersion: 'gemini-3.8-flash',
      };
      if (req.url.includes('streamGenerateContent')) {
        res.setHeader('content-type', 'text/event-stream');
        res.end(`data: ${JSON.stringify(value)}\n\n`);
      } else res.end(JSON.stringify(value));
    } else {
      const value = {
        id: 'chat-test',
        object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
        created: 1,
        model: body.model,
        choices: [
          {
            index: 0,
            [body.stream ? 'delta' : 'message']: {
              role: 'assistant',
              content: 'Gateway reply.',
              ...(body.model === 'deepseek/deepseek-v4-pro' ? { reasoning_content: 'Native thought.' } : {}),
            },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 3, completion_tokens: 4, total_tokens: 7 },
      };
      if (body.stream) {
        res.setHeader('content-type', 'text/event-stream');
        res.end(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`);
      } else res.end(JSON.stringify(value));
    }
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing server port');
  const configuration = {
    apiKey: `${settings.keyPrefix ?? 'mskv2_'}test_${randomUUID()}`,
    baseUrl: `http://127.0.0.1:${address.port}`,
  };
  const resolver = new MastraGateway(configuration);
  const model = (providerId: string, modelId: string, api?: 'chat' | 'responses', headers?: Record<string, string>) =>
    new ModelRouterLanguageModel(
      { id: `mastra/${providerId}/${modelId}`, apiKey: configuration.apiKey, ...(api ? { api } : {}), headers },
      [resolver],
    );
  return { model, requests, configuration };
}
const prompt = [
  {
    role: 'user' as const,
    content: [{ type: 'text' as const, text: 'Hello' }],
    providerOptions: { mastra: { createdAt: 123 } },
  },
];

describe('Gateway native SDK selection contract', () => {
  it('selects native Responses for an unprefixed model with only a Gateway key', async () => {
    const { configuration, requests } = await gateway(false, { keyPrefix: 'opaque-' });
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('OPENAI_BASE_URL', undefined);
    try {
      const router = new ModelRouterLanguageModel('openai/gpt-6.1-sol', [new MastraGateway(configuration)]);
      await router.doGenerate({ prompt });
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({ path: '/v1/responses', body: { model: 'openai/gpt-6.1-sol' } });
      expect(requests[0]!.headers.get('authorization')).toBe(`Bearer ${configuration.apiKey}`);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.each(
    ['none', 'configured', 'call', 'option'].flatMap(source => [false, true].map(stream => ({ source, stream }))),
  )(
    'uses native Anthropic PDF serialization and preserves explicit betas (source: $source, stream: $stream)',
    async ({ source, stream }) => {
      const { model, requests, configuration } = await gateway();
      const pdfBeta = 'pdfs-2024-09-25';
      const otherBeta = 'context-1m-2025-08-07';
      const headers = { 'anthropic-beta': `${pdfBeta},${otherBeta}` };
      const router = model('anthropic', 'claude-sonnet-4-5', undefined, source === 'configured' ? headers : undefined);
      const options = {
        prompt: [
          {
            role: 'user' as const,
            content: [
              {
                type: 'file' as const,
                mediaType: 'application/pdf',
                filename: 'invoice.pdf',
                data: new Uint8Array([37, 80, 68, 70]),
              },
            ],
          },
        ],
        providerOptions: { anthropic: { anthropicBeta: source === 'option' ? [pdfBeta, otherBeta] : [otherBeta] } },
        ...(source === 'call' ? { headers } : {}),
      };
      const result = await (stream ? router.doStream(options) : router.doGenerate(options));
      const parts = await Array.fromAsync(result.stream);
      expect(
        parts
          .filter(part => part.type === 'text-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Native Anthropic reply.');
      expect(parts.some(part => part.type === 'error')).toBe(false);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        path: '/v1/messages',
        body: {
          model: 'anthropic/claude-sonnet-4-5',
          messages: [
            {
              role: 'user',
              content: [
                { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: 'JVBERg==' } },
              ],
            },
          ],
        },
      });
      const betas =
        requests[0]!.headers
          .get('anthropic-beta')
          ?.split(',')
          .map(value => value.trim()) ?? [];
      expect(betas).toContain(otherBeta);
      expect(betas.includes(pdfBeta)).toBe(source !== 'none');
      expect(requests[0]!.headers.get('x-api-key')).toBe(configuration.apiKey);
    },
  );

  it.each(['enabled', 'disabled'].flatMap(thinking => [false, true].map(stream => ({ thinking, stream }))))(
    'uses native DeepSeek with Gateway JSON schema and reasoning (thinking: $thinking, stream: $stream)',
    async ({ thinking, stream }) => {
      const { model, requests } = await gateway();
      const router = model('deepseek', 'deepseek-v4-pro');
      const schema = {
        type: 'object',
        properties: { answer: { type: 'string' } },
        required: ['answer'],
        additionalProperties: false,
      };
      const options = {
        prompt,
        responseFormat: { type: 'json' as const, name: 'answer', schema },
        tools: [{ type: 'function' as const, name: 'lookup', strict: true, inputSchema: schema }],
        providerOptions: { deepseek: { thinking: { type: thinking }, reasoningEffort: 'high', userId: 'sdk_test' } },
      };
      const result = await (stream ? router.doStream(options) : router.doGenerate(options));
      const parts = await Array.fromAsync(result.stream);
      expect(
        parts
          .filter(part => part.type === 'text-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Gateway reply.');
      expect(
        parts
          .filter(part => part.type === 'reasoning-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Native thought.');
      expect(parts.some(part => part.type === 'error')).toBe(false);
      expect(requests).toHaveLength(1);
      expect(requests[0]).toMatchObject({
        path: '/v1/chat/completions',
        body: {
          model: 'deepseek/deepseek-v4-pro',
          user: 'sdk_test',
          reasoning: { enabled: thinking === 'enabled' },
          response_format: { type: 'json_schema', json_schema: { name: 'answer', schema, strict: true } },
          tools: [{ type: 'function', function: { name: 'lookup', strict: true, parameters: schema } }],
          ...(thinking === 'enabled' ? { reasoning_effort: 'high' } : {}),
        },
      });
      expect(requests[0]!.body).not.toHaveProperty('thinking');
      expect(requests[0]!.body).not.toHaveProperty('user_id');
    },
  );

  it.each(['mskv2_', 'msk-gateway-'].flatMap(keyPrefix => [false, true].map(stream => ({ keyPrefix, stream }))))(
    'falls back to Chat when discovery fails (key: $keyPrefix, stream: $stream)',
    async ({ keyPrefix, stream }) => {
      const { model, requests } = await gateway(false, { catalogStatus: 503, keyPrefix });
      const router = model('anthropic', 'claude-sonnet-4-5');
      const options = {
        prompt: [{ ...prompt[0]!, providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } } }],
      };
      const result = await (stream ? router.doStream(options) : router.doGenerate(options));
      const parts = await Array.fromAsync(result.stream);
      expect(
        parts
          .filter(part => part.type === 'text-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Gateway reply.');
      expect(parts.some(part => part.type === 'error')).toBe(false);
      expect(router.specificationVersion).toBe('v2');
      expect(requests).toHaveLength(1);
      expect(requests[0]!.path).toBe('/v1/chat/completions');
      expect(requests[0]!.body.messages).toMatchObject([
        { role: 'user', content: [{ type: 'text', text: 'Hello', cache_control: { type: 'ephemeral' } }] },
      ]);
    },
  );

  it.each(['mskv2_', 'msk-gateway-'])(
    'does not downgrade explicit APIs or native state when discovery fails (%s)',
    async keyPrefix => {
      const { model, requests } = await gateway(false, { catalogStatus: 503, keyPrefix });
      await expect(model('openai', 'gpt-6.1-sol', 'responses').doGenerate({ prompt })).rejects.toThrow(
        'catalog unavailable',
      );
      await expect(
        model('anthropic', 'claude-sonnet-4-5').doGenerate({
          prompt,
          providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } } },
        }),
      ).rejects.toThrow('catalog unavailable');
      await expect(
        model('anthropic', 'claude-sonnet-4-5').doGenerate({
          prompt: [
            {
              role: 'assistant',
              content: [
                { type: 'reasoning', text: 'Thought.', providerOptions: { anthropic: { signature: 'opaque' } } },
              ],
            },
          ],
        }),
      ).rejects.toThrow('catalog unavailable');
      await expect(
        model('openai', 'gpt-6.1-sol').doGenerate({
          prompt,
          providerOptions: { openai: { previousResponseId: 'resp-opaque' } },
        }),
      ).rejects.toThrow('catalog unavailable');
      expect(requests).toEqual([]);
    },
  );

  it.each(['chat', 'responses'] as const)('preserves native image-detail controls on %s', async api => {
    const { model, requests } = await gateway();
    await model('openai', 'gpt-6.1-sol', api).doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            {
              type: 'file',
              mediaType: 'image/png',
              data: new URL('https://example.test/image.png'),
              providerOptions: { openai: { imageDetail: 'low' } },
            },
          ],
        },
      ],
    });
    expect(requests[0]!.body).toMatchObject(
      api === 'chat'
        ? {
            messages: [
              {
                role: 'user',
                content: [{ type: 'image_url', image_url: { url: 'https://example.test/image.png', detail: 'low' } }],
              },
            ],
          }
        : {
            input: [
              {
                role: 'user',
                content: [{ type: 'input_image', image_url: 'https://example.test/image.png', detail: 'low' }],
              },
            ],
          },
    );
  });
  it('does not reuse a cached SDK bound to a previous gateway endpoint', async () => {
    const first = await gateway();
    const second = await gateway();
    const router = first.model('openai', 'gpt-6.1-sol');
    await router.doGenerate({ prompt });
    first.configuration.baseUrl = second.configuration.baseUrl;
    await router.doGenerate({ prompt });
    expect(first.requests).toHaveLength(1);
    expect(second.requests).toHaveLength(1);
  });
  it.each([false, true])(
    'keeps native and OpenRouter calls isolated in one cached router; streaming=%s',
    async stream => {
      const { model, requests } = await gateway();
      const router = model('openai', 'gpt-6.1-sol');
      await Promise.all(
        Array.from({ length: 12 }, async (_, lane) => {
          const native = lane % 2 === 0;
          const options = {
            prompt,
            headers: { 'x-test-lane': String(lane) },
            tools: [
              { type: 'function' as const, name: 'lookup', inputSchema: { type: 'object' as const }, strict: native },
            ],
            providerOptions: native
              ? { openai: { reasoningEffort: 'high' } }
              : { openrouter: { reasoning: { effort: 'low' } } },
          };
          const result = stream ? await router.doStream(options) : await router.doGenerate(options);
          const parts = stream ? await Array.fromAsync(result.stream) : result.content;
          const text = parts
            .filter(part => part.type === 'text' || part.type === 'text-delta')
            .map(part => (part.type === 'text' ? part.text : part.type === 'text-delta' ? part.delta : ''))
            .join('');
          expect(text).toBe(native ? '42' : 'Gateway reply.');
        }),
      );
      expect(requests).toHaveLength(12);
      for (const request of requests) {
        const native = Number(request.lane) % 2 === 0;
        expect(request.path).toBe(native ? '/v1/responses' : '/v1/chat/completions');
        expect(request.body.reasoning).toMatchObject({ effort: native ? 'high' : 'low' });
        const tools = request.body.tools as Array<{ strict?: boolean; function?: { strict?: boolean } }>;
        expect((tools[0]!.function ?? tools[0]!).strict).toBe(native);
      }
    },
  );

  it('uses the explicit API namespace when calling a model owned by another provider', async () => {
    const { model, requests } = await gateway();
    await model('anthropic', 'claude-sonnet-4-5', 'responses').doGenerate({
      prompt,
      providerOptions: { openai: { reasoningEffort: 'high' } },
    });
    expect(requests[0]).toMatchObject({
      path: '/v1/responses',
      body: { model: 'anthropic/claude-sonnet-4-5', reasoning: { effort: 'high' } },
    });
    await expect(
      model('anthropic', 'claude-sonnet-4-5', 'responses').doGenerate({
        prompt,
        providerOptions: { anthropic: { thinking: { type: 'enabled', budgetTokens: 1024 } } },
      }),
    ).rejects.toThrow('providerOptions.anthropic');
    expect(requests).toHaveLength(1);
  });
  it.each([false, true])('uses Google native wire only when the gateway advertises it; streaming=%s', async stream => {
    const { model, requests } = await gateway(true);
    const google = model('google', 'gemini-3.8-flash');
    const options = {
      prompt,
      providerOptions: { google: { thinkingConfig: { thinkingBudget: 1024, includeThoughts: true } } },
    };
    if (stream) {
      const parts = [];
      for await (const part of (await google.doStream(options)).stream) parts.push(part);
      expect(
        parts
          .filter(part => part.type === 'text-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Native Google reply.');
    } else
      expect((await google.doGenerate(options)).content).toContainEqual({ type: 'text', text: 'Native Google reply.' });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.path).toBe(
      `/v1beta/models/gemini-3.8-flash:${stream ? 'streamGenerateContent?alt=sse' : 'generateContent'}`,
    );
    expect(requests[0]!.body).toMatchObject({
      contents: [{ role: 'user', parts: [{ text: 'Hello' }] }],
      generationConfig: { thinkingConfig: { thinkingBudget: 1024 } },
    });
    expect(requests[0]!.body).not.toHaveProperty('model');
  });

  it.each([false, true])(
    'accepts Vercel reasoning items without a status through native xAI; streaming=%s',
    async stream => {
      const { model } = await gateway();
      const target = model('x-ai', 'grok-4.5');
      const parts = [];
      if (stream) for await (const part of (await target.doStream({ prompt })).stream) parts.push(part);
      else parts.push(...(await target.doGenerate({ prompt })).content);
      expect(parts.filter(part => part.type === 'error')).toEqual([]);
      expect(
        parts
          .filter(part => part.type === 'text' || part.type === 'text-delta')
          .map(part => (part.type === 'text' ? part.text : part.type === 'text-delta' ? part.delta : ''))
          .join(''),
      ).toBe('42');
      expect(JSON.stringify(parts)).toContain('opaque-xai-state');
    },
  );

  it('uses the gateway-owned path when Google native API is absent', async () => {
    const { model, requests } = await gateway();
    const result = await model('google', 'gemini-3.8-flash').doGenerate({ prompt });
    expect(result.content).toContainEqual({ type: 'text', text: 'Gateway reply.' });
    expect(requests[0]!.path).toBe('/v1/chat/completions');
    expect(JSON.stringify(requests[0]!.body)).not.toContain('createdAt');
  });

  it('reports missing Google native support before inference instead of dropping Google controls', async () => {
    const { model, requests } = await gateway();
    await expect(
      model('google', 'gemini-3.8-flash').doGenerate({
        prompt,
        providerOptions: { google: { thinkingConfig: { thinkingBudget: 1024 } } },
      }),
    ).rejects.toThrow('generateContent');
    expect(requests).toEqual([]);
  });

  it('sends remote PDFs as native Responses file URLs', async () => {
    const { model, requests } = await gateway();
    await model('openai', 'gpt-6.1-sol').doGenerate({
      prompt: [
        {
          role: 'user',
          content: [
            { type: 'text', text: 'Read the PDF.' },
            {
              type: 'file',
              mediaType: 'application/pdf',
              filename: 'invoice.pdf',
              data: new URL('https://example.test/invoice.pdf'),
            },
          ],
        },
      ],
    });
    expect(requests[0]).toMatchObject({
      path: '/v1/responses',
      body: {
        input: [
          {
            role: 'user',
            content: [
              { type: 'input_text', text: 'Read the PDF.' },
              { type: 'input_file', filename: 'invoice.pdf', file_url: 'https://example.test/invoice.pdf' },
            ],
          },
        ],
      },
    });
    expect(JSON.stringify(requests[0])).not.toContain('file_data');
  });
  it('honors an explicit Chat API while keeping native OpenAI controls and internal metadata separate', async () => {
    const { model, requests } = await gateway();
    await model('openai', 'gpt-6.1-sol', 'chat').doGenerate({
      prompt,
      providerOptions: { openai: { reasoningEffort: 'high' } },
    });
    expect(requests[0]).toMatchObject({
      path: '/v1/chat/completions',
      body: { model: 'openai/gpt-6.1-sol', reasoning_effort: 'high' },
    });
    expect(JSON.stringify(requests[0]!.body)).not.toContain('createdAt');
  });

  it('rejects unimplemented native namespaces before sending a request', async () => {
    const { model, requests } = await gateway();
    await expect(
      model('mistralai', 'test-model').doGenerate({
        prompt,
        providerOptions: { mistral: { reasoningEffort: 'high' } },
      }),
    ).rejects.toThrow('providerOptions.mistral');
    expect(requests).toEqual([]);
  });
  it.each([false, true])(
    'uses Chat for portable controls missing from Responses and preserves native sampling controls; streaming=%s',
    async stream => {
      const { model, requests } = await gateway();
      const target = model('openai', 'gpt-6.1-sol');
      const options = {
        prompt,
        topK: 20,
        stopSequences: ['END'],
        temperature: 0.6,
        providerOptions: { openai: { reasoningEffort: 'high' } },
      };
      const warnings = [];
      if (stream) {
        for await (const part of (await target.doStream(options)).stream)
          if (part.type === 'stream-start') warnings.push(...part.warnings);
      } else warnings.push(...(await target.doGenerate(options)).warnings);
      expect(requests[0]).toMatchObject({
        path: '/v1/chat/completions',
        body: { top_k: 20, stop: ['END'], temperature: 0.6, reasoning_effort: 'high' },
      });
      expect(warnings.some(warning => warning.type === 'unsupported' && warning.feature === 'topK')).toBe(false);
    },
  );
  it('refuses portable Chat controls when Responses is explicitly selected', async () => {
    const { model, requests } = await gateway();
    await expect(model('openai', 'gpt-6.1-sol', 'responses').doGenerate({ prompt, topK: 20 })).rejects.toThrow(
      'Use Chat',
    );
    expect(requests).toEqual([]);
  });

  it.each(['previousResponseId', 'reasoningEncryptedContent', 'itemId'])(
    'refuses Responses-only state on explicit Chat (%s)',
    async field => {
      const { model, requests } = await gateway();
      await expect(
        model('openai', 'gpt-6.1-sol', 'chat').doGenerate({
          prompt,
          providerOptions: { openai: { [field]: 'opaque-state' } },
        }),
      ).rejects.toThrow('Responses');
      expect(requests).toEqual([]);
    },
  );

  it('keeps Google inline media and thought signatures on function-call continuation', async () => {
    const { model, requests } = await gateway(true);
    const google = model('google', 'gemini-3.8-flash');
    const tools = [
      {
        type: 'function' as const,
        name: 'lookup',
        inputSchema: { type: 'object' as const, properties: { city: { type: 'string' } } },
      },
    ];
    const messages = [
      {
        role: 'user' as const,
        content: [
          { type: 'text' as const, text: 'Read the image and look up the weather.' },
          { type: 'file' as const, mediaType: 'image/png', data: { type: 'data' as const, data: 'aGVsbG8=' } },
        ],
      },
    ];
    const first = await google.doGenerate({ prompt: messages, tools });
    const call = first.content.find(part => part.type === 'tool-call');
    if (!call || call.type !== 'tool-call') throw new Error('Missing native Google function call');
    await google.doGenerate({
      tools,
      prompt: [
        ...messages,
        {
          role: 'assistant',
          content: [
            {
              type: 'tool-call',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              input: JSON.parse(call.input),
              providerOptions: call.providerMetadata,
            },
          ],
        },
        {
          role: 'tool',
          content: [
            {
              type: 'tool-result',
              toolCallId: call.toolCallId,
              toolName: call.toolName,
              output: { type: 'json', value: { temperature: 20 } },
            },
          ],
        },
      ],
    });
    expect(requests[0]!.body).toMatchObject({
      contents: [
        { parts: [{ text: expect.any(String) }, { inlineData: { mimeType: 'image/png', data: 'aGVsbG8=' } }] },
      ],
    });
    expect(JSON.stringify(requests[1]!.body)).toContain('google-signature');
    expect(JSON.stringify(requests[1]!.body)).toContain('functionResponse');
  });
});
