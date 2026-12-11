import { once } from 'node:events';
import { createServer } from 'node:http';
import type { Server, ServerResponse } from 'node:http';
import type { LanguageModelV2StreamPart } from '@ai-sdk/provider-v5';
import { afterEach, describe, expect, it } from 'vitest';
import { Agent } from '../../../agent/index.js';
import { ModelRouterLanguageModel } from '../router.js';
import { MastraGateway } from './mastra.js';

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});
async function serve(
  reply: (res: ServerResponse, body: Record<string, unknown>) => void,
  modelId = 'qwen/qwen3-235b-a22b',
) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (req, res) => {
    if (req.method !== 'POST' || req.url !== '/v1/chat/completions') {
      res.writeHead(404).end();
      return;
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    bodies.push(body);
    reply(res, body);
  });
  servers.push(server);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Missing HTTP test port');
  const model = new ModelRouterLanguageModel({ id: `mastra/${modelId}`, apiKey: 'mskv2_test' }, [
    new MastraGateway({ baseUrl: `http://127.0.0.1:${address.port}`, apiKey: 'mskv2_test' }),
  ]);
  return { model, bodies };
}
const prompt = [{ role: 'user' as const, content: [{ type: 'text' as const, text: 'Look up two values.' }] }];
const chunk = (delta: object, finish_reason: string | null = null) => ({
  id: 'chat-test',
  model: 'google/gemini-2.5-pro',
  choices: [{ index: 0, delta, finish_reason }],
});
const frame = (value: object) => `data: ${JSON.stringify(value)}\n\n`;
async function collect(stream: ReadableStream<LanguageModelV2StreamPart>) {
  const parts: LanguageModelV2StreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

async function requestThroughOpenRouter(
  options: Parameters<ModelRouterLanguageModel['doGenerate']>[0],
  modelId: string,
  stream: boolean,
) {
  const { model, bodies } = await serve((res, body) => {
    const value = {
      id: 'reply',
      model: body.model,
      object: body.stream ? 'chat.completion.chunk' : 'chat.completion',
      choices: [
        { index: 0, [body.stream ? 'delta' : 'message']: { role: 'assistant', content: 'ok' }, finish_reason: 'stop' },
      ],
      usage: { prompt_tokens: 2, completion_tokens: 1, total_tokens: 3 },
    };
    res.setHeader('content-type', body.stream ? 'text/event-stream' : 'application/json');
    res.end(body.stream ? `data: ${JSON.stringify(value)}\n\ndata: [DONE]\n\n` : JSON.stringify(value));
  }, modelId);
  const call = {
    ...options,
    providerOptions: {
      ...options.providerOptions,
      openrouter: { user: 'compatibility-test', ...options.providerOptions?.openrouter },
    },
  };
  if (stream) await Array.fromAsync((await model.doStream(call)).stream);
  else await model.doGenerate(call);
  return bodies[0]!;
}

describe('Gateway OpenRouter compatibility over HTTP', () => {
  it.each(
    ['reasoning', 'reasoning_content'].flatMap(field => [false, true].map(signatureOnly => ({ field, signatureOnly }))),
  )(
    'keeps ordered $field and complete signed blocks on replay (signature-only middle: $signatureOnly)',
    async ({ field, signatureOnly }) => {
      const signature = 'block-signature';
      const details = [
        { type: 'reasoning.text', text: 'A', id: 'thought' },
        {
          type: 'reasoning.text',
          text: signatureOnly ? null : 'B',
          id: 'thought',
          ...(signatureOnly ? { signature } : {}),
        },
        { type: 'reasoning.text', text: 'C', id: 'thought', ...(!signatureOnly ? { signature } : {}) },
      ];
      const { model, bodies } = await serve(res => {
        res.writeHead(200, { 'content-type': 'text/event-stream' });
        res.end(
          details
            .map((detail, index) =>
              frame(
                chunk({
                  [field]: ['A', 'B', 'C'][index],
                  reasoning_details: [detail],
                }),
              ),
            )
            .join('') +
            frame(chunk({ content: 'Answer.' }, 'stop')) +
            'data: [DONE]\n\n',
        );
      });
      const agent = new Agent({ id: 'reasoning-order', name: 'Reasoning order', instructions: 'Answer.', model });
      const output = await agent.stream('Hello');
      await output.consumeStream();
      const response = await output.response;
      const assistant = response.messages.find(message => message.role === 'assistant');
      expect(assistant?.content).toEqual(expect.any(Array));
      if (!assistant || typeof assistant.content === 'string') throw new Error('Missing assistant content');
      expect(
        assistant.content
          .filter(part => part.type === 'reasoning')
          .map(part => part.text)
          .join(''),
      ).toBe('ABC');
      expect(JSON.stringify(assistant)).toContain(signature);
      const continuation = await agent.stream([...response.messages, { role: 'user', content: 'Continue' }]);
      await continuation.consumeStream();
      expect(bodies).toHaveLength(2);
      expect(bodies[1]!.messages).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            role: 'assistant',
            reasoning: 'ABC',
            reasoning_details: [
              { type: 'reasoning.text', id: 'thought', text: signatureOnly ? 'AC' : 'ABC', signature },
            ],
          }),
        ]),
      );
    },
  );

  it.each([
    { field: 'reasoning', text: null },
    { field: 'reasoning_content', text: null },
    { field: 'reasoning', text: '' },
    { field: 'reasoning', text: 'Think once.' },
  ])('preserves $field beside signed reasoning details with text=$text', async ({ field, text }) => {
    const detail = { type: 'reasoning.text', text, signature: 'opaque-signature', id: 'thought' };
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        frame(chunk({ [field]: 'Think once.', reasoning_details: [detail] })) +
          frame(chunk({ content: 'Answer.' }, 'stop')) +
          'data: [DONE]\n\n',
      );
    });
    const parts = await collect((await model.doStream({ prompt })).stream);
    expect(
      parts
        .filter(part => part.type === 'reasoning-delta')
        .map(part => part.delta)
        .join(''),
    ).toBe('Think once.');
    expect(parts.some(part => part.type === 'error')).toBe(false);
    expect(parts.filter(part => part.type === 'reasoning-end').map(part => part.providerMetadata)).toContainEqual({
      openrouter: { reasoning_details: [detail] },
    });
  });

  it('does not label a complete JSON audio response interrupted when the supplier omits its finish reason', async () => {
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: null,
              message: {
                role: 'assistant',
                content: null,
                audio: { id: 'audio-complete', data: 'AQIDBA==' },
              },
            },
          ],
        }),
      );
    });
    const result = await model.doGenerate({
      prompt,
      providerOptions: {
        mastraGateway: { audio: { format: 'pcm16', voice: 'alloy' } },
      },
    });
    expect(result.finishReason).toEqual({ unified: 'other', raw: undefined });
    expect(result.content).toContainEqual(expect.objectContaining({ type: 'file', mediaType: 'audio/pcm' }));
  });
  it('decodes UTF-8 split across bytes, interleaved function arguments, signed reasoning and trailing usage', async () => {
    const details = [{ type: 'reasoning.encrypted', format: 'google-gemini-v1', data: 'signature', id: 'thought' }];
    const { model, bodies } = await serve(async res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const wire =
        ': keepalive\n\n' +
        [
          chunk({ reasoning: 'Think β.' }),
          chunk({
            content: 'Answer β.',
            tool_calls: [
              { index: 0, id: 'one', type: 'function', function: { name: 'first', arguments: '{"a":' } },
              { index: 1, id: 'two', type: 'function', function: { name: 'second', arguments: '{"b":' } },
            ],
          }),
          chunk({
            tool_calls: [
              { index: 1, function: { arguments: '2}' } },
              { index: 0, function: { arguments: '1}' } },
            ],
            reasoning_details: details,
          }),
          chunk({}, 'tool_calls'),
          {
            choices: [],
            usage: {
              prompt_tokens: 10,
              completion_tokens: 5,
              total_tokens: 15,
              completion_tokens_details: { reasoning_tokens: 2 },
            },
          },
        ]
          .map(frame)
          .join('') +
        'data: [DONE]\n\n';
      for (const byte of Buffer.from(wire)) {
        res.write(Buffer.of(byte));
        await new Promise<void>(resolve => setImmediate(resolve));
      }
      res.end();
    });
    const parts = await collect((await model.doStream({ prompt, includeRawChunks: true })).stream);
    expect(
      parts
        .filter(part => part.type === 'text-delta')
        .map(part => part.delta)
        .join(''),
    ).toBe('Answer β.');
    expect(
      parts
        .filter(part => part.type === 'tool-call')
        .map(part => ({ id: part.toolCallId, name: part.toolName, args: JSON.parse(part.input) })),
    ).toEqual(
      expect.arrayContaining([
        { id: 'one', name: 'first', args: { a: 1 } },
        { id: 'two', name: 'second', args: { b: 2 } },
      ]),
    );
    expect(parts.find(part => part.type === 'reasoning-end')?.providerMetadata).toEqual({
      openrouter: { reasoning_details: details },
    });
    expect(parts.find(part => part.type === 'finish')).toMatchObject({
      finishReason: { unified: 'tool-calls' },
      usage: { inputTokens: { total: 10 }, outputTokens: { total: 5, reasoning: 2 } },
    });
    expect(parts.some(part => part.type === 'raw')).toBe(true);
    expect(bodies[0]).toMatchObject({ model: 'qwen/qwen3-235b-a22b', stream_options: { include_usage: true } });
  });

  it('reports an interrupted response when the stream ends without a finish reason', async () => {
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(frame(chunk({ content: 'Partial' })) + 'data: [DONE]\n\n');
    });
    const parts = await collect((await model.doStream({ prompt })).stream);
    expect(parts.find(part => part.type === 'finish')).toMatchObject({ finishReason: { unified: 'interrupted' } });
  });

  it('does not turn malformed streamed JSON into a successful answer', async () => {
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end('data: {invalid}\n\ndata: [DONE]\n\n');
    });
    const parts = await collect((await model.doStream({ prompt })).stream);
    expect(parts.some(part => part.type === 'error')).toBe(true);
    expect(parts.find(part => part.type === 'finish')).toMatchObject({ finishReason: { unified: 'error' } });
  });

  it('cancels the HTTP response when its consumer cancels the stream', async () => {
    let closed!: () => void;
    const disconnected = new Promise<void>(resolve => {
      closed = resolve;
    });
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write(frame(chunk({ content: 'Start' })));
      const interval = setInterval(() => res.write(': keepalive\n\n'), 20);
      res.once('close', () => {
        clearInterval(interval);
        closed();
      });
    });
    const reader = (await model.doStream({ prompt })).stream.getReader();
    await reader.read();
    await reader.cancel();
    await Promise.race([
      disconnected,
      new Promise((_, reject) =>
        setTimeout(() => reject(new Error('Cancelled gateway stream stayed connected')), 2000),
      ),
    ]);
  });

  it.each([null, 'stop'])('assembles audio deltas and preserves the supplier finish state: %s', async finishReason => {
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(
        [
          chunk({ audio: { id: 'audio-stream', data: 'AQIDBA==', transcript: 'Cedar ' } }),
          chunk({ audio: { data: 'BQYHCA==', transcript: '731', expires_at: 2000000000 } }),
          chunk({}, finishReason),
        ]
          .map(frame)
          .join('') + 'data: [DONE]\n\n',
      );
    });
    const parts = await collect(
      (
        await model.doStream({
          prompt,
          providerOptions: { mastraGateway: { audio: { format: 'pcm16', voice: 'alloy' } } },
        })
      ).stream,
    );
    const files = parts.filter(part => part.type === 'file');
    expect(files).toHaveLength(1);
    expect(parts.find(part => part.type === 'finish')).toMatchObject({
      finishReason: { unified: finishReason ? 'stop' : 'interrupted' },
    });
    expect(files[0]).toMatchObject({
      mediaType: 'audio/pcm',
      data: 'AQIDBAUGBwg=',
      providerMetadata: {
        mastraGateway: { audio: { id: 'audio-stream', transcript: 'Cedar 731', expires_at: 2000000000 } },
      },
    });
  });
  it('preserves generated image and audio data instead of treating them as empty text', async () => {
    const { model } = await serve(res => {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          choices: [
            {
              finish_reason: 'stop',
              message: {
                role: 'assistant',
                content: null,
                images: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } }],
                audio: { data: 'AQIDBA==', id: 'audio-1' },
              },
            },
          ],
          usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
        }),
      );
    });
    const result = await model.doGenerate({
      prompt,
      providerOptions: { mastraGateway: { audio: { format: 'mp3', voice: 'alloy' } } },
    });
    expect(result.content).toEqual(
      expect.arrayContaining([
        { type: 'file', mediaType: 'image/png', data: 'aGVsbG8=' },
        expect.objectContaining({ type: 'file', mediaType: 'audio/mpeg', data: 'AQIDBA==' }),
      ]),
    );
  });
});

const image = {
  type: 'file' as const,
  mediaType: 'image/png',
  data: 'aGVsbG8=',
};
const pdf = {
  type: 'file' as const,
  filename: 'report.pdf',
  mediaType: 'application/pdf',
  data: 'JVBERi0xLjc=',
};
const imageWire = { type: 'image_url', image_url: { url: 'data:image/png;base64,aGVsbG8=' } };
const options = (prompt: Parameters<ModelRouterLanguageModel['doGenerate']>[0]['prompt']) => ({ prompt });

describe('Gateway Chat content contract', async () => {
  it.each(['google/gemini-2.5-pro', 'mistralai/magistral-medium-2509', 'qwen/qwen3-235b-a22b'])(
    'keeps a user image and an identical tool-result image in their own messages: %s',
    async model => {
      const body = await requestThroughOpenRouter(
        options([
          { role: 'user', content: [{ type: 'text', text: 'Compare these images.' }, image] },
          { role: 'assistant', content: [{ type: 'tool-call', toolCallId: 'lookup', toolName: 'lookup', input: {} }] },
          {
            role: 'tool',
            content: [
              {
                type: 'tool-result',
                toolCallId: 'lookup',
                toolName: 'lookup',
                output: { type: 'content', value: [{ type: 'media', mediaType: image.mediaType, data: image.data }] },
              },
            ],
          },
        ]),
        model,
        false,
      );
      expect(body.messages).toEqual([
        { role: 'user', content: [{ type: 'text', text: 'Compare these images.' }, imageWire] },
        {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
        },
        { role: 'tool', name: 'lookup', tool_call_id: 'lookup', content: [imageWire] },
      ]);
    },
  );

  it('preserves multiple equal files and their order across separate tool results', async () => {
    const body = await requestThroughOpenRouter(
      options([
        {
          role: 'tool',
          content: ['first', 'second'].map(toolCallId => ({
            type: 'tool-result' as const,
            toolCallId,
            toolName: 'lookup',
            output: {
              type: 'content' as const,
              value: [
                { type: 'text' as const, text: toolCallId },
                { type: 'media' as const, mediaType: pdf.mediaType, data: pdf.data, filename: pdf.filename },
                { type: 'media' as const, mediaType: pdf.mediaType, data: pdf.data, filename: pdf.filename },
              ],
            },
          })),
        },
      ]),
      'google/gemini-2.5-pro',
      true,
    );
    expect(body.messages).toEqual(
      ['first', 'second'].map(id => ({
        role: 'tool',
        name: 'lookup',
        tool_call_id: id,
        content: [
          { type: 'text', text: id },
          { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0xLjc=', filename: 'report.pdf' } },
          { type: 'file', file: { file_data: 'data:application/pdf;base64,JVBERi0xLjc=', filename: 'report.pdf' } },
        ],
      })),
    );
  });

  it('preserves mixed strict function schemas and gateway structured output', async () => {
    const schema = {
      type: 'object' as const,
      properties: { ok: { type: 'boolean' } },
      required: ['ok'],
      additionalProperties: false,
    };
    const body = await requestThroughOpenRouter(
      {
        ...options([{ role: 'user', content: [{ type: 'text', text: 'Return an answer.' }] }]),
        tools: [true, false].map(strict => ({ type: 'function', name: String(strict), inputSchema: schema, strict })),
        toolChoice: { type: 'required' },
        responseFormat: { type: 'json', name: 'Answer', schema },
      },
      'deepseek/deepseek-v4-pro',
      true,
    );
    expect(body.tools).toEqual(
      [true, false].map(strict => ({
        type: 'function',
        function: { name: String(strict), description: undefined, parameters: schema, strict },
      })),
    );
    expect(body.response_format).toEqual({
      type: 'json_schema',
      json_schema: { name: 'Answer', description: undefined, schema, strict: true },
    });
    expect(body.tool_choice).toBe('required');
    expect(body.stream_options).toEqual({ include_usage: true });
  });

  it('replays opaque reasoning independently of visible text', async () => {
    const details = [
      { type: 'reasoning.encrypted', id: 'thought', data: 'opaque-signature', format: 'google-gemini-v1' },
    ];
    const body = await requestThroughOpenRouter(
      options([
        {
          role: 'assistant',
          content: [
            { type: 'reasoning', text: 'Thought.', providerOptions: { mastraGateway: { reasoning_details: details } } },
            { type: 'tool-call', toolCallId: 'lookup', toolName: 'lookup', input: {} },
          ],
        },
      ]),
      'google/gemini-2.5-pro',
      false,
    );
    expect(body.messages).toEqual([
      {
        role: 'assistant',
        content: null,
        reasoning: 'Thought.',
        reasoning_details: details,
        tool_calls: [{ id: 'lookup', type: 'function', function: { name: 'lookup', arguments: '{}' } }],
      },
    ]);
  });

  it('does not send a file reference belonging to a different provider', async () => {
    await expect(
      requestThroughOpenRouter(
        options([
          {
            role: 'user',
            content: JSON.parse(
              JSON.stringify([{ ...pdf, data: { type: 'reference', reference: { anthropic: 'anthropic-file' } } }]),
            ),
          },
        ]),
        'openai/gpt-5',
        false,
      ),
    ).rejects.toThrow('No gateway file reference for openai');
  });
  it('does not forward internal Agent message metadata as gateway controls', async () => {
    const body = await requestThroughOpenRouter(
      options([
        {
          role: 'user',
          content: [{ type: 'text', text: 'Hello' }],
          providerOptions: { mastra: { createdAt: 123, toolPayloadTransform: { internal: true } } },
        },
      ]),
      'google/gemini-2.5-pro',
      false,
    );
    expect(JSON.stringify(body)).not.toContain('createdAt');
    expect(JSON.stringify(body)).not.toContain('toolPayloadTransform');
  });
  it('replays generated images and provider audio IDs using assistant history fields', async () => {
    const body = await requestThroughOpenRouter(
      options([
        {
          role: 'assistant',
          content: [
            image,
            {
              type: 'file' as const,
              mediaType: 'audio/mpeg',
              data: 'AQIDBA==',
              providerOptions: { mastraGateway: { audio: { id: 'audio-one' } } },
            },
          ],
        },
      ]),
      'openai/audio-model',
      false,
    );
    expect(body.messages).toEqual([
      { role: 'assistant', content: null, images: [imageWire], audio: { id: 'audio-one' } },
    ]);
  });
});
