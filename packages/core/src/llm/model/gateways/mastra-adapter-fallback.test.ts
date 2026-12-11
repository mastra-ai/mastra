import { once } from 'node:events';
import { writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { afterAll, describe, expect, it } from 'vitest';
import { ModelRouterLanguageModel } from '../router.js';
import { GATEWAY_AUTH_HEADER } from './constants.js';
import { MastraGateway } from './mastra.js';

const evidence: unknown[] = [];
afterAll(() => {
  const path = process.env.GATEWAY_FALLBACK_EVIDENCE_PATH;
  if (path) writeFileSync(path, JSON.stringify(evidence, null, 2));
});

const cases = [
  ...['openai', 'anthropic', 'google', 'x-ai', 'deepseek', 'qwen'].flatMap(owner =>
    [false, true].flatMap(oauth =>
      [false, true].map(stream => ({ owner, oauth, stream, keyPrefix: oauth ? 'msk_' : 'mskv2_' })),
    ),
  ),
  ...['mskv2_', 'msk-gateway-'].flatMap(keyPrefix =>
    [false, true].map(stream => ({ owner: 'anthropic', oauth: true, stream, keyPrefix })),
  ),
];
describe('Gateway fallback requests over HTTP', () => {
  it.each(cases)('preserves $owner (OAuth: $oauth, stream: $stream, key: $keyPrefix)', async testCase => {
    const { owner, oauth, stream, keyPrefix } = testCase;
    const requests: Array<{ path: string; body: string; authorization?: string; gatewayAuthorization?: string }> = [];
    const server = createServer(async (request, response) => {
      if (request.method !== 'POST') {
        response.writeHead(404).end();
        return;
      }
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const raw = Buffer.concat(chunks).toString();
      const body = JSON.parse(raw);
      requests.push({
        path: request.url!,
        body: raw,
        authorization: request.headers.authorization,
        gatewayAuthorization: request.headers[GATEWAY_AUTH_HEADER.toLowerCase()] as string | undefined,
      });
      const anthropic = request.url === '/v1/messages';
      const value = anthropic
        ? {
            id: 'reply',
            type: 'message',
            role: 'assistant',
            model: body.model,
            content: [{ type: 'text', text: 'Fallback reply.' }],
            stop_reason: 'end_turn',
            stop_sequence: null,
            usage: { input_tokens: 2, output_tokens: 1 },
          }
        : {
            id: 'reply',
            object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                [body.stream ? 'delta' : 'message']: { role: 'assistant', content: 'Fallback reply.' },
                finish_reason: 'stop',
              },
            ],
            usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
          };
      response.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
      if (!body.stream) response.end(JSON.stringify(value));
      else if (!anthropic) response.end(`data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n`);
      else {
        const frames = [
          {
            type: 'message_start',
            message: { ...value, content: [], stop_reason: null, usage: { input_tokens: 2, output_tokens: 0 } },
          },
          { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
          { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'Fallback reply.' } },
          { type: 'content_block_stop', index: 0 },
          {
            type: 'message_delta',
            delta: { stop_reason: 'end_turn', stop_sequence: null },
            usage: { output_tokens: 1 },
          },
          { type: 'message_stop' },
        ];
        response.end(frames.map(frame => `event: ${frame.type}\ndata: ${JSON.stringify(frame)}\n\n`).join(''));
      }
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    try {
      const address = server.address();
      if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
      const apiKey = `${keyPrefix}fallback_test`;
      const gateway = new MastraGateway({
        apiKey,
        baseUrl: `http://127.0.0.1:${address.port}`,
        ...(oauth
          ? {
              customFetch: (async (input, init) => {
                const headers = new Headers(init?.headers);
                headers.set('Authorization', 'Bearer test-oauth');
                return fetch(input, { ...init, headers });
              }) as typeof fetch,
            }
          : {}),
      });
      const router = new ModelRouterLanguageModel({ id: `mastra/${owner}/fallback-test`, apiKey }, [gateway]);
      const options = {
        prompt: [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Use lookup if needed.' }] }],
        maxOutputTokens: 64,
        tools: [
          {
            type: 'function' as const,
            name: 'lookup',
            inputSchema: { type: 'object', properties: {}, additionalProperties: false },
            strict: true,
          },
        ],
        providerOptions: { openrouter: { user: 'fallback-test', reasoning: { effort: 'low' } } },
      };
      const result = await (stream ? router.doStream(options) : router.doGenerate(options));
      const parts: LanguageModelV2StreamPart[] = await Array.fromAsync(result.stream);
      expect(
        parts
          .filter(part => part.type === 'text-delta')
          .map(part => part.delta)
          .join(''),
      ).toBe('Fallback reply.');
      expect(parts.some(part => part.type === 'error')).toBe(false);
      expect(parts.some(part => part.type === 'finish')).toBe(true);
      expect(requests).toHaveLength(1);
      expect(requests[0]!.path).toBe(oauth && owner === 'anthropic' ? '/v1/messages' : '/v1/chat/completions');
      expect(requests[0]!.authorization).toBe(`Bearer ${oauth ? 'test-oauth' : apiKey}`);
      expect(requests[0]!.gatewayAuthorization).toBe(oauth ? `Bearer ${apiKey}` : undefined);
      expect(JSON.parse(requests[0]!.body)).toMatchObject({
        model: oauth && owner === 'anthropic' ? 'fallback-test' : `${owner}/fallback-test`,
        tools: expect.arrayContaining([
          expect.objectContaining(
            oauth && owner === 'anthropic'
              ? { name: 'lookup' }
              : { function: expect.objectContaining({ name: 'lookup' }) },
          ),
        ]),
      });
      evidence.push({ owner, oauth, stream, requests });
    } finally {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    }
  });
});
