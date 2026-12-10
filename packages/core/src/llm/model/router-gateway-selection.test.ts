import { once } from 'node:events';
import { createServer } from 'node:http';
import { createOpenAI } from '@ai-sdk/openai-v7';
import { createOpenRouter } from '@openrouter/ai-sdk-provider-v6';
import { describe, expect, it } from 'vitest';
import type { GatewayModelRequest, MastraModelGatewayInterface } from './gateways/base.js';
import { ModelRouterLanguageModel } from './router.js';

describe('Gateway adapter selection over HTTP', () => {
  it.each([
    [false, false],
    [false, true],
    [true, false],
    [true, true],
  ])('keeps SDK selection and legacy fallback working (stream: %s, selector: %s)', async (stream, useSelector) => {
    const received: string[] = [];
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST' || request.url !== '/v1/chat/completions') {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = JSON.parse(Buffer.concat(chunks).toString());
      const adapter = String(request.headers['x-adapter']);
      received.push(adapter);
      const value = {
        id: 'selection-test',
        object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
        model: body.model,
        created: 1,
        choices: [
          {
            index: 0,
            [body.stream ? 'delta' : 'message']: { role: 'assistant', content: adapter },
            finish_reason: 'stop',
          },
        ],
        usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
      };
      response.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
      response.end(body.stream ? `data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n` : JSON.stringify(value));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
      const baseURL = `http://127.0.0.1:${address.port}/v1`;
      const fallback = (request: GatewayModelRequest) =>
        createOpenRouter({ apiKey: request.apiKey, baseURL, headers: { 'x-adapter': 'fallback' } }).chat(
          request.modelId,
        );
      const gateway: MastraModelGatewayInterface = {
        id: 'selection-test',
        name: 'Selection test',
        fetchProviders: async () => ({}),
        buildUrl: () => baseURL,
        getApiKey: async () => 'test-key',
        resolveLanguageModel: fallback,
        selectLanguageModel: (_request, options) => {
          const native = options?.providerOptions?.selectionTest?.native === true;
          return {
            cacheKey: native ? 'native' : 'fallback',
            resolve: request =>
              native
                ? createOpenAI({ apiKey: request.apiKey, baseURL, headers: { 'x-adapter': 'native' } }).chat(
                    request.modelId,
                  )
                : fallback(request),
          };
        },
      };
      if (!useSelector) delete gateway.selectLanguageModel;
      const router = new ModelRouterLanguageModel('selection-test/example/test-model', [gateway]);
      for (const adapter of ['fallback', 'native', 'fallback', 'native']) {
        const options = {
          prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Identify this adapter.' }] }],
          providerOptions: { selectionTest: { native: adapter === 'native' } },
        };
        const result = await (stream ? router.doStream(options) : router.doGenerate(options));
        const parts = await Array.fromAsync(result.stream);
        expect(
          parts
            .filter(part => part.type === 'text-delta')
            .map(part => part.delta)
            .join(''),
        ).toBe(useSelector ? adapter : 'fallback');
        expect(parts.some(part => part.type === 'finish')).toBe(true);
        expect(parts.some(part => part.type === 'error')).toBe(false);
      }
      expect(received).toEqual(useSelector ? ['fallback', 'native', 'fallback', 'native'] : Array(4).fill('fallback'));
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
