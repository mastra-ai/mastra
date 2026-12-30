import { once } from 'node:events';
import { createServer } from 'node:http';
import { inspect } from 'node:util';
import { createOpenAI } from '@ai-sdk/openai-v5';
import { APICallError } from '@internal/ai-sdk-v5';
import { describe, expect, it, vi } from 'vitest';
import { MastraLLMVNext } from '../../llm/model/model.loop';
import type { IMastraLogger } from '../../logger';
import { Mastra } from '../../mastra';
import { Agent } from '../agent';

const prompt = 'private-prompt-marker';
const cookie = 'private-cookie-marker';
const bodyMarker = 'unrecognized-body-marker';
const quota = { error: { message: 'You have no credits remaining.', code: 'insufficient_quota' } };

function captureLogger() {
  return {
    debug: vi.fn(),
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    trackException: vi.fn(),
    getTransports: vi.fn().mockReturnValue(new Map()),
    listLogs: vi.fn(),
    listLogsByRunId: vi.fn(),
  } satisfies IMastraLogger;
}

async function withProvider(
  status: number,
  body: string,
  test: (model: ReturnType<typeof createOpenAI>) => Promise<void>,
  name?: string,
) {
  const server = createServer((req, res) => {
    req.resume();
    res.writeHead(status, {
      'content-type': status === 429 ? 'application/json' : 'text/plain',
      'set-cookie': cookie,
      'x-request-id': 'req_32987',
    });
    res.end(body);
  });
  const listening = once(server, 'listening');
  server.listen(0, '127.0.0.1');
  try {
    await listening;
    const address = server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP address');
    await test(createOpenAI({ name, apiKey: 'test-key', baseURL: `http://127.0.0.1:${address.port}/v1` }));
  } finally {
    await new Promise<void>((resolve, reject) => server.close(error => (error ? reject(error) : resolve())));
  }
}

function expectNoRawLogs(logger: ReturnType<typeof captureLogger>) {
  const rendered = inspect([...logger.error.mock.calls, ...logger.warn.mock.calls], { depth: null });
  for (const value of [
    prompt,
    cookie,
    bodyMarker,
    'requestBodyValues',
    'responseHeaders',
    'responseBody',
    'AI_APICallError',
  ]) {
    expect(rendered).not.toContain(value);
  }
}

describe('upstream API error logging (#32987)', () => {
  it('keeps raw diagnostics out of the map-results finish callback', async () => {
    const body = `${bodyMarker}\nsecond line`;
    await withProvider(502, body, async openai => {
      const logger = captureLogger();
      const stream = vi.spyOn(MastraLLMVNext.prototype, 'stream');
      try {
        const agent = new Agent({
          id: 'upstream-finish',
          name: 'Upstream Finish',
          instructions: 'Answer.',
          model: openai.chat('finish-model'),
          mastra: new Mastra({ logger }),
        });
        const output = await agent.stream(prompt, { modelSettings: { maxRetries: 0 } });
        let error: unknown;
        for await (const chunk of output.fullStream) {
          if (chunk.type === 'error') error = chunk.payload.error;
        }
        expect(APICallError.isInstance(error)).toBe(true);

        const onFinish = stream.mock.calls[0]?.[0].options?.onFinish;
        expect(onFinish).toBeTypeOf('function');
        logger.error.mockClear();
        logger.debug.mockClear();
        // The HTTP failure terminates in the loop rather than delivering an error finish payload.
        // Exercise the real finish callback independently with the same SDK error.
        await onFinish?.({
          finishReason: 'error',
          error,
          model: { provider: 'openai.chat', modelId: 'finish-model' },
        });

        expectNoRawLogs(logger);
        expect(logger.error.mock.calls).toEqual([
          [
            expect.stringMatching(
              /^Upstream LLM API error from openai\.chat \(model: finish-model\): HTTP 502 \(request id req_32987\) \(run id .+\)$/,
            ),
            { reason: expect.any(String) },
          ],
        ]);
        expect(logger.debug).toHaveBeenCalledWith('Upstream LLM API error details', expect.objectContaining({ error }));
      } finally {
        stream.mockRestore();
      }
    });
  });

  it('logs compact diagnostics for a failed model before trying the fallback', async () => {
    const body = `${bodyMarker}\nsecond line`;
    await withProvider(429, JSON.stringify(quota), async primary => {
      await withProvider(502, body, async secondary => {
        const logger = captureLogger();
        const agent = new Agent({
          id: 'upstream-fallback',
          name: 'Upstream Fallback',
          instructions: 'Answer.',
          model: [
            { id: 'primary', model: primary.chat('primary-model'), maxRetries: 0 },
            { id: 'secondary', model: secondary.chat('secondary-model'), maxRetries: 0 },
          ],
          mastra: new Mastra({ logger }),
        });

        const error: unknown = await agent.generate(prompt, { modelSettings: { maxRetries: 0 } }).catch(error => error);
        expect(APICallError.isInstance(error)).toBe(true);
        expect(error).toMatchObject({ statusCode: 502, responseBody: body });
        expectNoRawLogs(logger);
        expect(logger.warn).toHaveBeenCalledWith(
          expect.stringContaining(
            'Model openai.chat/primary-model failed; falling back to openai.chat/secondary-model (attempt 1/2): HTTP 429 insufficient_quota',
          ),
          { reason: 'You have no credits remaining.' },
        );
        expect(logger.error).toHaveBeenCalledWith(
          expect.stringMatching(/Upstream LLM API error .*secondary-model.*HTTP 502/),
          expect.anything(),
        );
      });
    });
  });

  it('names the provider and model selected by prepareStep in the terminal error log', async () => {
    const body = `${bodyMarker}\nsecond line`;
    await withProvider(429, JSON.stringify(quota), async primary => {
      await withProvider(
        502,
        body,
        async alternate => {
          const logger = captureLogger();
          const agent = new Agent({
            id: 'upstream-prepare-step',
            name: 'Upstream Prepare Step',
            instructions: 'Answer.',
            model: primary.chat('primary-model'),
            mastra: new Mastra({ logger }),
          });
          const error: unknown = await agent
            .generate(prompt, {
              prepareStep: () => ({ model: alternate.chat('alternate-model'), modelSettings: { maxRetries: 0 } }),
            })
            .catch(error => error);

          expect(APICallError.isInstance(error)).toBe(true);
          expect(error).toMatchObject({ statusCode: 502, responseBody: body });
          expectNoRawLogs(logger);
          expect(logger.error).toHaveBeenCalledWith(
            expect.stringContaining(
              'Upstream LLM API error from alternate-provider.chat (model: alternate-model): HTTP 502',
            ),
            expect.anything(),
          );
        },
        'alternate-provider',
      );
    });
  });

  it.each([
    {
      method: 'generate',
      status: 429,
      body: JSON.stringify(quota),
      reason: 'HTTP 429 insufficient_quota',
    },
    { method: 'stream', status: 502, body: `${bodyMarker}\nsecond line`, reason: 'HTTP 502' },
  ] as const)('keeps raw $status diagnostics out of $method ERROR logs', async ({ method, status, body, reason }) => {
    await withProvider(status, body, async openai => {
      const logger = captureLogger();
      const agent = new Agent({
        id: 'upstream-api-error',
        name: 'Upstream API Error',
        instructions: 'Answer.',
        model: openai.chat('test-model'),
        mastra: new Mastra({ logger }),
      });
      let observedError: unknown;
      if (method === 'generate') {
        observedError = await agent.generate(prompt, { modelSettings: { maxRetries: 0 } }).catch(error => error);
      } else {
        const output = await agent.stream(prompt, { modelSettings: { maxRetries: 0 } });
        for await (const chunk of output.fullStream) {
          if (chunk.type === 'error') observedError = chunk.payload.error;
        }
      }
      expect(APICallError.isInstance(observedError)).toBe(true);
      expect(observedError).toMatchObject({ statusCode: status, responseBody: body });
      expectNoRawLogs(logger);
      const upstream = logger.error.mock.calls.filter(([message]) => message.startsWith('Upstream LLM API error'));
      expect(upstream).toHaveLength(1);
      expect(upstream[0]).toEqual([expect.stringContaining(reason), { reason: expect.any(String) }]);
      expect(upstream[0][0]).toContain('test-model');
      expect(upstream[0][0]).toContain('req_32987');
      expect(upstream[0][0]).not.toMatch(/[\r\n\u2028\u2029]/);
      expect(logger.debug).toHaveBeenCalledWith(
        'Upstream LLM API error details',
        expect.objectContaining({ error: observedError }),
      );
    });
  });
  it.each(['generate', 'stream'] as const)(
    'keeps a provider explanation that echoes the prompt out of the $method ERROR message (#34093)',
    async method => {
      const echoed = `The response was filtered. Prompt: "${prompt}"`;
      await withProvider(429, JSON.stringify({ error: { message: echoed, code: 'content_filter' } }), async openai => {
        const logger = captureLogger();
        const agent = new Agent({
          id: 'upstream-echo',
          name: 'Upstream Echo',
          instructions: 'Answer.',
          model: openai.chat('test-model'),
          mastra: new Mastra({ logger }),
        });
        if (method === 'generate') {
          await agent.generate(prompt, { modelSettings: { maxRetries: 0 } }).catch(() => undefined);
        } else {
          const output = await agent.stream(prompt, { modelSettings: { maxRetries: 0 } });
          for await (const _chunk of output.fullStream) {
            // drain
          }
        }
        const upstream = logger.error.mock.calls.filter(([message]) => message.startsWith('Upstream LLM API error'));
        expect(upstream).toHaveLength(1);
        expect(upstream[0][0]).toContain('HTTP 429 content_filter');
        expect(upstream[0][0]).toContain('req_32987');
        expect(upstream[0][0]).not.toContain(prompt);
        expect(upstream[0][1]).toEqual({ reason: echoed });
      });
    },
  );
});
