import { once } from 'node:events';
import { createServer } from 'node:http';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Agent } from '../../agent';
import { MastraGateway } from './gateways/mastra';
import { ModelRouterLanguageModel } from './router';

describe('automatic Mastra Gateway routing', () => {
  beforeEach(() => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', 'gateway-key');
    vi.stubEnv('OPENAI_API_KEY', undefined);
    vi.stubEnv('OPENAI_BASE_URL', undefined);
  });

  afterEach(() => vi.unstubAllEnvs());

  it.each(['openai/gpt-5', 'mastra/openai/gpt-5'] as const)(
    'sends %s with the Gateway key and catalog ID',
    async model => {
      const requests: unknown[] = [];
      const server = createServer(async (req, res) => {
        if (req.method === 'GET' && req.url === '/v1/models') {
          res.setHeader('Content-Type', 'application/json');
          res.end(JSON.stringify({ data: [{ id: 'openai/gpt-5', endpoints: ['chat'] }] }));
          return;
        }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const { model: id, stream } = JSON.parse(Buffer.concat(chunks).toString());
        requests.push([req.url, req.headers.authorization, id, Boolean(stream)]);
        const response = JSON.stringify({
          id: 'test',
          created: 1,
          model: id,
          object: stream ? 'chat.completion.chunk' : 'chat.completion',
          choices: [
            {
              index: 0,
              [stream ? 'delta' : 'message']: { role: 'assistant', content: 'hello' },
              finish_reason: 'stop',
            },
          ],
          usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
        });
        res.setHeader('Content-Type', stream ? 'text/event-stream' : 'application/json');
        res.end(stream ? `data: ${response}\n\ndata: [DONE]\n\n` : response);
      });
      server.listen(0, '127.0.0.1');
      await once(server, 'listening');
      try {
        const address = server.address();
        if (!address || typeof address === 'string') throw new Error('Missing test server port');
        vi.stubEnv('MASTRA_GATEWAY_URL', 'http://127.0.0.1:' + address.port);
        if (model.startsWith('mastra/')) vi.stubEnv('OPENAI_API_KEY', 'direct-key');
        const agent = new Agent({ id: 'test', name: 'test', instructions: 'Respond briefly.', model });
        const result = await agent.generate('hi', { maxRetries: 0 });
        expect(result.text).toBe('hello');
        const streamed = await agent.stream('hi', { maxRetries: 0 });
        expect(await streamed.text).toBe('hello');
        expect(requests).toEqual([
          ['/v1/chat/completions', 'Bearer gateway-key', 'openai/gpt-5', false],
          ['/v1/chat/completions', 'Bearer gateway-key', 'openai/gpt-5', true],
        ]);
      } finally {
        server.closeAllConnections();
        server.close();
      }
    },
  );

  it('preserves direct credentials, including provider aliases and explicit configuration', async () => {
    vi.stubEnv('GOOGLE_API_KEY', undefined);
    vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'google-key');
    vi.stubEnv('OPENAI_API_KEY', 'openai-key');
    expect(await new ModelRouterLanguageModel('google/gemini-2.5-flash')._resolveProviderApiKey()).toBe('google-key');
    expect(await new ModelRouterLanguageModel('openai/gpt-5')._resolveProviderApiKey()).toBe('openai-key');
    vi.stubEnv('OPENAI_API_KEY', undefined);
    expect(
      await new ModelRouterLanguageModel({ id: 'openai/gpt-5', apiKey: 'explicit' })._resolveProviderApiKey(),
    ).toBe('explicit');
    expect(new ModelRouterLanguageModel({ id: 'openai/gpt-5', headers: { Authorization: 'private' } }).gatewayId).toBe(
      'models.dev',
    );
    expect(new ModelRouterLanguageModel({ id: 'openai/gpt-5', url: 'https://custom.test' }).gatewayId).toBe(
      'models.dev',
    );
    vi.stubEnv('OPENAI_BASE_URL', 'https://custom.test');
    expect(new ModelRouterLanguageModel('openai/gpt-5').gatewayId).toBe('models.dev');
  });

  it('keeps custom gateway claims ahead of the default and supports a configured Gateway key', () => {
    vi.stubEnv('MASTRA_GATEWAY_API_KEY', undefined);
    const gateway = new MastraGateway({ apiKey: 'configured' });
    const custom = {
      name: 'Corp',
      id: 'corp',
      handlesModel: () => true,
      fetchProviders: async () => ({}),
      buildUrl: () => 'https://corp.test',
      getApiKey: async () => 'corp',
      resolveLanguageModel: () => {
        throw new Error('unused');
      },
    };
    expect(new ModelRouterLanguageModel('openai/gpt-5', [gateway, custom]).gatewayId).toBe('corp');
    expect(new ModelRouterLanguageModel('openai/gpt-5', [gateway]).gatewayId).toBe('mastra');
    expect(new ModelRouterLanguageModel('openai/gpt-5').gatewayId).toBe('models.dev');
  });
});
