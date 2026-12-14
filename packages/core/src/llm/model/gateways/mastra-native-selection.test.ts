import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import { afterEach, describe, expect, it } from 'vitest';
import { ModelRouterLanguageModel } from '../router.js';
import { MastraGateway } from './mastra.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function gateway(googleNative = false) {
  const requests: Array<{ path: string; body: Record<string, unknown>; lane?: string }> = [];
  const server = createServer(async (req, res) => {
    res.setHeader('content-type', 'application/json');
    if (req.url === '/v1/models') {
      res.end(
        JSON.stringify({
          data: [
            { id: 'google/gemini-3.8-flash', endpoints: googleNative ? ['chat', 'generateContent'] : ['chat'] },
            { id: 'openai/gpt-6.1-sol', endpoints: ['chat', 'responses'] },
            { id: 'mistralai/test-model', endpoints: ['chat'] },
            { id: 'x-ai/grok-4.5', endpoints: ['chat', 'responses'] },
            { id: 'anthropic/claude-sonnet-4-5', endpoints: ['chat', 'messages', 'responses'] },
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
    requests.push({ path: req.url!, body, lane: req.headers['x-test-lane'] as string | undefined });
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
            [body.stream ? 'delta' : 'message']: { role: 'assistant', content: 'Gateway reply.' },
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
  const configuration = { apiKey: `mskv2_test_${randomUUID()}`, baseUrl: `http://127.0.0.1:${address.port}` };
  const resolver = new MastraGateway(configuration);
  const model = (providerId: string, modelId: string, api?: 'chat' | 'responses') =>
    new ModelRouterLanguageModel(
      { id: `mastra/${providerId}/${modelId}`, apiKey: configuration.apiKey, ...(api ? { api } : {}) },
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

describe('Gateway protocol selection and fallback', () => {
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

  it('uses the gateway-owned path when Google native API is absent', async () => {
    const { model, requests } = await gateway();
    const result = await model('google', 'gemini-3.8-flash').doGenerate({ prompt });
    expect(result.content).toContainEqual({ type: 'text', text: 'Gateway reply.' });
    expect(requests[0]!.path).toBe('/v1/chat/completions');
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
});
