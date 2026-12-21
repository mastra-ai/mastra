import { AsyncLocalStorage } from 'node:async_hooks';
import { createHash, randomBytes } from 'node:crypto';
import type { MastraToolInvocation } from '@mastra/core/agent/message-list';
import { ModelRouterLanguageModel } from '@mastra/core/llm';
import probeImageSize from 'probe-image-size';
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';

import { buildPdf } from './__tests__/pdf-fixture';
import { TokenCounter } from './token-counter';

vi.mock('probe-image-size', () => ({
  default: vi.fn(),
}));

function createMessage(content: any) {
  return {
    id: 'msg-1',
    role: 'assistant',
    createdAt: new Date(),
    content,
  } as any;
}

function getCachedEstimateByKind(part: any, kind: string) {
  const cache = part.providerMetadata.mastra.tokenEstimate;
  const entries = cache.key ? [cache] : Object.values(cache);
  return entries.filter((entry: any) => entry.key.includes(kind)).at(-1);
}

function pdfMessage(pdf: Buffer) {
  return createMessage({
    format: 2,
    parts: [
      {
        type: 'file',
        data: `data:application/pdf;base64,${pdf.toString('base64')}`,
        mimeType: 'application/pdf',
        filename: 'drawing.pdf',
      },
    ],
  });
}

const TOOL_NAME = 'findUserTool';
const TOOL_ARGS = { name: 'Dero Israel' };

/**
 * One assistant message that holds a single tool invocation in the given state. `extra` overrides
 * or adds invocation fields such as `approval`, `errorText`, `toolName` or `args`.
 */
function createToolInvocationMessage(state: MastraToolInvocation['state'], extra: Record<string, unknown> = {}) {
  return createMessage({
    format: 2,
    parts: [
      {
        type: 'tool-invocation',
        toolInvocation: {
          state,
          toolCallId: 'tool-1',
          toolName: TOOL_NAME,
          args: TOOL_ARGS,
          ...extra,
        },
      },
    ],
  });
}

async function createToolResultPartFromExecutedTool({
  toolName,
  args,
  execute,
  toModelOutput,
}: {
  toolName: string;
  args: Record<string, unknown>;
  execute: (args: Record<string, unknown>) => unknown | Promise<unknown>;
  toModelOutput: (output: unknown) => unknown | Promise<unknown>;
}) {
  const result = await execute(args);
  const modelOutput = await toModelOutput(result);

  return {
    type: 'tool-invocation',
    toolInvocation: {
      state: 'result',
      toolCallId: 'tool-1',
      toolName,
      args,
      result,
    },
    providerMetadata: {
      mastra: {
        modelOutput,
      },
    },
  } as const;
}

describe('TokenCounter', () => {
  const originalFetch = globalThis.fetch;

  beforeEach(() => {
    vi.mocked(probeImageSize as any).mockReset();
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
    vi.unstubAllEnvs();
  });

  describe('tokenx estimation', () => {
    it('produces correct token counts for basic input', () => {
      const counter = new TokenCounter();
      const tokens = counter.countString('hello world');
      expect(tokens).toBeGreaterThan(0);
      expect(typeof tokens).toBe('number');
    });

    it('two instances produce identical counts for the same input', () => {
      const a = new TokenCounter();
      const b = new TokenCounter();
      const text = 'The quick brown fox jumps over the lazy dog';

      expect(a.countString(text)).toBe(b.countString(text));
    });

    it('uses a tokenx cache source marker', () => {
      const message = createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'tokenx cache marker sample' }],
      });

      const counter = new TokenCounter();
      counter.countMessage(message);

      expect(message.content.parts[0].providerMetadata.mastra.tokenEstimate.source).toContain('tokenx');
    });
  });

  describe('runWithModelContext', () => {
    it('reuses one AsyncLocalStorage across instances so per-request counters do not register new ones', async () => {
      const runSpy = vi.spyOn(AsyncLocalStorage.prototype, 'run');
      try {
        for (let i = 0; i < 25; i++) {
          await new TokenCounter().runWithModelContext('openai/gpt-4o', async () => {});
        }

        expect(runSpy).toHaveBeenCalledTimes(25);
        expect(new Set(runSpy.mock.contexts).size).toBe(1);
      } finally {
        runSpy.mockRestore();
      }
    });

    it('scopes model context per instance across awaits and nesting', async () => {
      const a = new TokenCounter({ model: 'anthropic/claude-sonnet-4-5' });
      const b = new TokenCounter();
      const contextOf = (counter: TokenCounter) => counter['getModelContext']();

      await a.runWithModelContext('openai/gpt-4o', async () => {
        await Promise.resolve();
        expect(contextOf(a)).toEqual({ provider: 'openai', modelId: 'gpt-4o' });
        expect(contextOf(b)).toBeUndefined();

        await b.runWithModelContext({ provider: 'google', modelId: 'gemini-2.5-flash' }, async () => {
          await Promise.resolve();
          expect(contextOf(a)).toEqual({ provider: 'openai', modelId: 'gpt-4o' });
          expect(contextOf(b)).toEqual({ provider: 'google', modelId: 'gemini-2.5-flash' });
        });

        expect(contextOf(b)).toBeUndefined();
      });

      expect(contextOf(a)).toEqual({ provider: 'anthropic', modelId: 'claude-sonnet-4-5' });
    });

    it('isolates concurrent runs on shared and per-request counters', async () => {
      const shared = new TokenCounter();
      const contextOf = (counter: TokenCounter) => counter['getModelContext']();
      const models = ['openai/gpt-4o', 'anthropic/claude-sonnet-4-5', 'google/gemini-2.5-flash'];
      const tick = (ms: number) => new Promise(resolve => setTimeout(resolve, ms));

      const runs = Array.from({ length: 30 }, async (_, i) => {
        const [provider, modelId] = models[i % models.length]!.split('/');
        const perRequest = new TokenCounter();
        const sharedSeen: unknown[] = [];
        const perRequestSeen: unknown[] = [];

        await Promise.all([
          shared.runWithModelContext({ provider, modelId }, async () => {
            for (let step = 0; step < 3; step++) {
              await tick((i * 7 + step * 3) % 5);
              sharedSeen.push(contextOf(shared));
            }
          }),
          perRequest.runWithModelContext({ provider, modelId }, async () => {
            await tick(i % 4);
            perRequestSeen.push(contextOf(perRequest), contextOf(shared));
          }),
        ]);

        return { expected: { provider, modelId }, sharedSeen, perRequestSeen };
      });

      for (const { expected, sharedSeen, perRequestSeen } of await Promise.all(runs)) {
        expect(sharedSeen).toEqual([expected, expected, expected]);
        // Sibling scopes don't leak into each other: the shared counter is unset inside perRequest's scope.
        expect(perRequestSeen).toEqual([expected, undefined]);
      }
    });
  });

  describe('countString', () => {
    it('returns 0 for empty string', () => {
      const counter = new TokenCounter();
      expect(counter.countString('')).toBe(0);
    });

    it('returns 0 for falsy input', () => {
      const counter = new TokenCounter();
      expect(counter.countString(null as any)).toBe(0);
      expect(counter.countString(undefined as any)).toBe(0);
    });
  });

  describe('image counting', () => {
    it('counts image url parts with a stable integer estimate', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: new URL('https://example.com/cat.png') }],
      });

      const tokens = counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(tokens).toBeGreaterThan(80);
      expect(Number.isInteger(tokens)).toBe(true);
      expect(cachedEntry.tokens).toBe(85);
    });

    it('treats http image strings as urls instead of base64 payloads', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: 'https://example.com/cat.png' }],
      });

      const tokens = counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(tokens).toBeGreaterThan(80);
      expect(tokens).toBeLessThan(200);
      expect(cachedEntry.tokens).toBe(85);
    });

    it('probes remote image url dimensions during async local fallback when metadata is missing', async () => {
      vi.mocked(probeImageSize as any).mockResolvedValue({ width: 2048, height: 1024 });

      const counter = new TokenCounter({ model: 'test-model' as any });
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: 'https://example.com/cat.png' }],
      });

      const tokens = await counter.countMessageAsync(message);
      const part = message.content.parts[0];

      expect(probeImageSize).toHaveBeenCalledWith(
        'https://example.com/cat.png',
        expect.objectContaining({
          open_timeout: 2500,
          response_timeout: 2500,
          read_timeout: 2500,
          follow_max: 2,
        }),
      );
      expect(part.providerMetadata.mastra.imageDimensions).toEqual({ width: 2048, height: 1024 });
      expect(part.providerMetadata.mastra.tokenEstimate.tokens).toBe(1105);
      expect(tokens).toBeGreaterThan(1100);
    });

    it('uses the provider endpoint before probing remote image dimensions', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ input_tokens: 1851 }),
      });
      globalThis.fetch = fetchMock as typeof fetch;

      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: 'https://example.com/cat.png' }],
      });

      const tokens = await counter.countMessageAsync(message);

      expect(tokens).toBeGreaterThan(1800);
      expect(fetchMock).toHaveBeenCalledTimes(1);
      expect(probeImageSize).not.toHaveBeenCalled();
    });

    it('reuses cached remote attachment counts on async recounts', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
      vi.mocked(probeImageSize as any).mockResolvedValue({ width: 2048, height: 1024 });
      const fetchMock = vi.fn().mockResolvedValue({
        ok: true,
        json: async () => ({ input_tokens: 1851 }),
      });
      globalThis.fetch = fetchMock as typeof fetch;

      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: 'https://example.com/cat.png' }],
      });

      const firstTokens = await counter.countMessageAsync(message);
      const secondTokens = await counter.countMessageAsync(message);

      expect(firstTokens).toBe(secondTokens);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('dedupes in-flight remote attachment counts for identical attachments', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
      const fetchMock = vi.fn(
        () =>
          new Promise(resolve => {
            setTimeout(() => {
              resolve({
                ok: true,
                json: async () => ({ input_tokens: 130 }),
              });
            }, 10);
          }),
      );
      globalThis.fetch = fetchMock as typeof fetch;

      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const createPdfMessage = () =>
        createMessage({
          format: 2,
          parts: [
            {
              type: 'file',
              data: 'https://example.com/specs/floorplan.pdf',
              mimeType: 'application/pdf',
              filename: 'floorplan.pdf',
            },
          ],
        });

      const [firstTokens, secondTokens] = await Promise.all([
        counter.countMessageAsync(createPdfMessage()),
        counter.countMessageAsync(createPdfMessage()),
      ]);

      expect(firstTokens).toBe(secondTokens);
      expect(fetchMock).toHaveBeenCalledTimes(1);
    });

    it('does not treat non-attachment parts as remote-count eligible', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as typeof fetch;

      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const message = createMessage({
        format: 2,
        parts: [
          { type: 'text', text: 'hello world' },
          { type: 'data-om-status', data: { active: true } },
        ],
      });

      await counter.countMessageAsync(message);

      expect(fetchMock).not.toHaveBeenCalled();
    });

    describe('configured provider API keys', () => {
      const remotePdfMessage = () =>
        createMessage({
          format: 2,
          parts: [
            {
              type: 'file',
              data: 'https://example.com/specs/plan.pdf',
              mimeType: 'application/pdf',
              filename: 'plan.pdf',
            },
          ],
        });

      it.each([
        {
          provider: 'openai',
          model: 'openai/gpt-5',
          envVars: ['OPENAI_API_KEY'],
          body: { input_tokens: 4321 },
          readKey: (init: RequestInit) => (init.headers as Record<string, string>).Authorization,
          expectedKey: 'Bearer configured-openai',
        },
        {
          provider: 'anthropic',
          model: 'anthropic/claude-sonnet-4-5',
          envVars: ['ANTHROPIC_API_KEY'],
          body: { input_tokens: 4321 },
          readKey: (init: RequestInit) => (init.headers as Record<string, string>)['x-api-key'],
          expectedKey: 'configured-anthropic',
        },
        {
          provider: 'google',
          model: 'google/gemini-2.5-flash',
          envVars: ['GOOGLE_GENERATIVE_AI_API_KEY', 'GOOGLE_API_KEY'],
          body: { totalTokens: 4321 },
          readKey: (init: RequestInit) => (init.headers as Record<string, string>)['x-goog-api-key'],
          expectedKey: 'configured-google',
        },
      ])('counts $provider attachments with a configured key and no env key', async c => {
        for (const envVar of c.envVars) vi.stubEnv(envVar, '');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => c.body });
        globalThis.fetch = fetchMock as typeof fetch;

        const counter = new TokenCounter({
          model: c.model,
          apiKeys: { [c.provider]: `configured-${c.provider}` },
        });
        const tokens = await counter.countMessageAsync(remotePdfMessage());

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(c.readKey(fetchMock.mock.calls[0]![1])).toBe(c.expectedKey);
        expect(tokens).toBeGreaterThan(4321);
      });

      it('prefers the configured key over the env key', async () => {
        vi.stubEnv('OPENAI_API_KEY', 'env-openai');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 10 }) });
        globalThis.fetch = fetchMock as typeof fetch;

        const counter = new TokenCounter({ model: 'openai/gpt-5', apiKeys: { openai: 'configured-openai' } });
        await counter.countMessageAsync(remotePdfMessage());

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>).Authorization).toBe(
          'Bearer configured-openai',
        );
      });

      it('keeps the local estimate when no key is configured or set in the env', async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as typeof fetch;

        const counter = new TokenCounter({ model: 'openai/gpt-5', apiKeys: { anthropic: 'other-provider' } });
        const tokens = await counter.countMessageAsync(remotePdfMessage());

        expect(fetchMock).not.toHaveBeenCalled();
        expect(tokens).toBeGreaterThan(0);
      });

      it('falls back to the local estimate when the provider rejects the configured key', async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn().mockResolvedValue({ ok: false, status: 401, json: async () => ({}) });
        globalThis.fetch = fetchMock as typeof fetch;

        const counter = new TokenCounter({ model: 'openai/gpt-5', apiKeys: { openai: 'bad-key' } });
        const tokens = await counter.countMessageAsync(remotePdfMessage());

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(tokens).toBeGreaterThan(0);
      });

      it("counts with the main model's key when no key is configured", async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 4321 }) });
        globalThis.fetch = fetchMock as typeof fetch;

        const model = new ModelRouterLanguageModel({ id: 'openai/gpt-5', apiKey: 'main-model-key' });
        const counter = new TokenCounter();
        const tokens = await counter.runWithModelContext(
          { provider: model.provider, modelId: model.modelId, model } as any,
          () => counter.countMessageAsync(remotePdfMessage()),
        );

        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>).Authorization).toBe(
          'Bearer main-model-key',
        );
        expect(tokens).toBeGreaterThan(4321);
      });

      it("prefers a configured key over the main model's key", async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 10 }) });
        globalThis.fetch = fetchMock as typeof fetch;

        const model = new ModelRouterLanguageModel({ id: 'openai/gpt-5', apiKey: 'main-model-key' });
        const counter = new TokenCounter({ apiKeys: { openai: 'configured-openai' } });
        await counter.runWithModelContext({ provider: model.provider, modelId: model.modelId, model } as any, () =>
          counter.countMessageAsync(remotePdfMessage()),
        );

        expect((fetchMock.mock.calls[0]![1].headers as Record<string, string>).Authorization).toBe(
          'Bearer configured-openai',
        );
      });

      it("never sends a custom endpoint's key to the provider count endpoint", async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as typeof fetch;

        const model = new ModelRouterLanguageModel({
          id: 'openai/gpt-5',
          url: 'http://localhost:9999/v1',
          apiKey: 'custom-endpoint-key',
        });
        const counter = new TokenCounter();
        await counter.runWithModelContext({ provider: model.provider, modelId: model.modelId, model } as any, () =>
          counter.countMessageAsync(remotePdfMessage()),
        );

        expect(fetchMock).not.toHaveBeenCalled();
      });

      it.each([
        {
          name: 'a custom url',
          setup: () => {},
          config: { id: 'openai/gpt-5' as const, url: 'http://localhost:9999/v1', apiKey: 'custom-endpoint-key' },
        },
        {
          name: 'OPENAI_BASE_URL',
          setup: () => vi.stubEnv('OPENAI_BASE_URL', 'https://llm-proxy.corp.example/v1'),
          config: { id: 'openai/gpt-5' as const, apiKey: 'proxy-key' },
        },
      ])('makes no count call for a model routed through $name, even with an env key', async c => {
        vi.stubEnv('OPENAI_API_KEY', 'env-openai');
        c.setup();
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 10 }) });
        globalThis.fetch = fetchMock as typeof fetch;

        const model = new ModelRouterLanguageModel(c.config);
        const counter = new TokenCounter();
        const tokens = await counter.runWithModelContext(
          { provider: model.provider, modelId: model.modelId, model } as any,
          () => counter.countMessageAsync(remotePdfMessage()),
        );

        expect(fetchMock).not.toHaveBeenCalled();
        expect(tokens).toBeGreaterThan(0);
      });

      it.each([
        { name: 'a string model ID', run: (counter: TokenCounter) => counter.countMessageAsync(remotePdfMessage()) },
        {
          name: 'a plain provider/modelId context',
          run: (counter: TokenCounter) =>
            counter.runWithModelContext({ provider: 'openai', modelId: 'gpt-5' }, () =>
              counter.countMessageAsync(remotePdfMessage()),
            ),
        },
      ])('makes no count call for $name when OPENAI_BASE_URL is set at count time', async c => {
        vi.stubEnv('OPENAI_API_KEY', 'env-openai');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 10 }) });
        globalThis.fetch = fetchMock as typeof fetch;

        const counter = new TokenCounter({ model: 'openai/gpt-5', apiKeys: { openai: 'configured-openai' } });
        vi.stubEnv('OPENAI_BASE_URL', 'https://proxy.example/v1');
        const tokens = await c.run(counter);

        expect(fetchMock).not.toHaveBeenCalled();
        expect(tokens).toBeGreaterThan(0);
      });

      it('never sends a configured key for mastra/ or openrouter/ models', async () => {
        vi.stubEnv('OPENAI_API_KEY', '');
        const fetchMock = vi.fn();
        globalThis.fetch = fetchMock as typeof fetch;

        for (const model of ['mastra/openai/gpt-5', 'openrouter/openai/gpt-5']) {
          const counter = new TokenCounter({ model, apiKeys: { openai: 'configured-openai' } });
          await counter.countMessageAsync(remotePdfMessage());
        }

        expect(fetchMock).not.toHaveBeenCalled();
      });
    });

    it('extracts inline image dimensions from image bytes when metadata is missing', () => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image:
              'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVQIHWP4////fwAJ+wP9KobjigAAAABJRU5ErkJggg==',
          },
        ],
      });

      const tokens = counter.countMessage(message);
      const part = message.content.parts[0];

      expect(tokens).toBeGreaterThan(80);
      expect(part.providerMetadata.mastra.imageDimensions).toEqual({ width: 1, height: 1 });
      expect(part.providerMetadata.mastra.tokenEstimate.tokens).toBe(85);
    });

    it('counts data-uri image parts with deterministic fallback sizing', () => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const dataUriImage = `data:image/png;base64,${'a'.repeat(2000000)}`;
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: dataUriImage }],
      });

      const tokens = counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(tokens).toBeGreaterThan(700);
      expect(cachedEntry.tokens).toBe(765);
    });

    it('counts image-like file parts by mime type instead of serializing the full payload', () => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const dataUriImage = `data:image/png;base64,${'a'.repeat(2000000)}`;
      const message = createMessage({
        format: 2,
        parts: [{ type: 'file', data: dataUriImage, mimeType: 'image/png', filename: 'cat.png' }],
      });

      const tokens = counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(tokens).toBeGreaterThan(700);
      expect(tokens).toBeLessThan(1000);
      expect(cachedEntry.tokens).toBe(765);
    });

    it('counts image-like file parts by filename when mime type is missing or generic', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: new URL('https://example.com/reference-board.png'),
            mimeType: 'application/octet-stream',
          },
        ],
      });

      const tokens = counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(tokens).toBeGreaterThan(80);
      expect(tokens).toBeLessThan(200);
      expect(cachedEntry.tokens).toBe(85);
    });

    it('keeps URL-only non-image files on descriptor-only local counting', () => {
      const counter = new TokenCounter();
      const pdfUrlMessage = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: 'https://example.com/specs/floorplan.pdf',
            mimeType: 'application/pdf',
            filename: 'floorplan.pdf',
          },
        ],
      });

      const pdfUrlTokens = counter.countMessage(pdfUrlMessage);

      // URL-only file parts have no measurable body, so they fall back to the
      // small descriptor-only estimate.
      expect(pdfUrlTokens).toBeGreaterThan(0);
      expect(pdfUrlTokens).toBeLessThan(50);
    });

    describe('PDF page-based estimates', () => {
      const MB = 1024 * 1024;
      const providers = [
        { name: 'OpenAI', model: { provider: 'openai', modelId: 'gpt-5' } },
        { name: 'an unknown provider', model: undefined },
      ] as const;

      for (const { name, model } of providers) {
        it(`estimates a 1-page 1 MB PDF under 5,000 tokens for ${name}`, () => {
          const tokens = new TokenCounter(model ? { model } : undefined).countMessage(
            pdfMessage(buildPdf({ pages: 1, sizeBytes: MB })),
          );

          expect(tokens).toBeLessThan(5_000);
        });

        it(`estimates a 30-page PDF at least 10x a 1-page PDF of the same size for ${name}`, () => {
          const onePage = new TokenCounter(model ? { model } : undefined).countMessage(
            pdfMessage(buildPdf({ pages: 1, sizeBytes: MB })),
          );
          const thirtyPages = new TokenCounter(model ? { model } : undefined).countMessage(
            pdfMessage(buildPdf({ pages: 30, sizeBytes: MB })),
          );

          expect(thirtyPages).toBeGreaterThanOrEqual(onePage * 10);
        });
      }

      it('does not grow with file size for a single page', () => {
        const small = new TokenCounter().countMessage(pdfMessage(buildPdf({ pages: 1, sizeBytes: 200 * 1024 })));
        const large = new TokenCounter().countMessage(pdfMessage(buildPdf({ pages: 1, sizeBytes: 6 * MB })));

        expect(large - small).toBeLessThan(100);
      });

      it('reads the page count from compressed object streams', () => {
        const plain = new TokenCounter().countMessage(pdfMessage(buildPdf({ pages: 30, sizeBytes: MB })));
        const compressed = new TokenCounter().countMessage(
          pdfMessage(buildPdf({ pages: 30, sizeBytes: MB, objectStreams: true })),
        );

        expect(compressed).toBe(plain);
      });

      it('orders providers by their per-page cost for the same PDF', () => {
        const pdf = buildPdf({ pages: 10, sizeBytes: MB });
        const count = (provider: string, modelId: string) =>
          new TokenCounter({ model: { provider, modelId } }).countMessage(pdfMessage(pdf));

        const google = count('google', 'gemini-2.5-flash');
        const openai = count('openai', 'gpt-5');
        const anthropic = count('anthropic', 'claude-sonnet-4-5');

        expect(google).toBeLessThan(openai);
        expect(openai).toBeLessThanOrEqual(anthropic);
        // Ten pages at 560 tokens each (measured with Gemini countTokens on 2.5 and 3), plus the
        // message overhead.
        expect(google).toBeGreaterThanOrEqual(5_600);
        expect(google).toBeLessThan(5_600 + 100);
      });

      it('uses the real provider behind mastra/ and openrouter/ model IDs', () => {
        const pdf = buildPdf({ pages: 10, sizeBytes: MB });
        const count = (model: string | { provider: string; modelId: string }) =>
          new TokenCounter({ model }).countMessage(pdfMessage(pdf));

        const google = count('google/gemini-2.5-flash');
        const anthropic = count('anthropic/claude-sonnet-4-5');

        // String IDs, as passed in OM config.
        expect(count('mastra/google/gemini-2.5-flash')).toBe(google);
        expect(count('openrouter/google/gemini-2.5-flash')).toBe(google);
        expect(count('openrouter/anthropic/claude-sonnet-4.5')).toBe(anthropic);
        // The model router reports OpenRouter models as provider 'openrouter', model 'anthropic/...'.
        expect(count({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.5' })).toBe(anthropic);
        expect(count({ provider: 'mastra', modelId: 'google/gemini-2.5-flash' })).toBe(google);
      });

      it('never sends mastra/ or openrouter/ PDFs to a provider count endpoint', async () => {
        vi.stubEnv('ANTHROPIC_API_KEY', 'test-anthropic-key');
        vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-google-key');
        const fetchMock = vi
          .fn()
          .mockResolvedValue({ ok: true, json: async () => ({ input_tokens: 1, totalTokens: 1 }) });
        globalThis.fetch = fetchMock as typeof fetch;
        const pdf = buildPdf({ pages: 10, sizeBytes: MB });
        const countAsync = (model: string | { provider: string; modelId: string }) =>
          new TokenCounter({ model }).countMessageAsync(pdfMessage(pdf));
        const estimate = (model: string) => new TokenCounter({ model }).countMessage(pdfMessage(pdf));

        const anthropic = estimate('anthropic/claude-sonnet-4-5');
        const google = estimate('google/gemini-2.5-flash');
        expect(await countAsync('openrouter/anthropic/claude-sonnet-4.5')).toBe(anthropic);
        expect(await countAsync({ provider: 'openrouter', modelId: 'anthropic/claude-sonnet-4.5' })).toBe(anthropic);
        expect(await countAsync('openrouter/google/gemini-2.5-flash')).toBe(google);
        expect(await countAsync('mastra/google/gemini-2.5-flash')).toBe(google);
        expect(await countAsync({ provider: 'mastra', modelId: 'anthropic/claude-sonnet-4-5' })).toBe(anthropic);
        expect(fetchMock).not.toHaveBeenCalled();

        // The same keys do reach the endpoint when the user configured the provider directly.
        await countAsync('anthropic/claude-sonnet-4-5');
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(String(fetchMock.mock.calls[0]![0])).toContain('api.anthropic.com');
      });

      it('keeps configured gateway routing when counting PDFs', async () => {
        vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-google-key');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ totalTokens: 1 }) });
        globalThis.fetch = fetchMock as typeof fetch;
        const model = new ModelRouterLanguageModel('mastra/google/gemini-2.5-flash');
        const message = pdfMessage(buildPdf({ pages: 1, sizeBytes: MB }));
        const counter = new TokenCounter();
        const expected = new TokenCounter({ model: 'google/gemini-2.5-flash' }).countMessage(
          pdfMessage(buildPdf({ pages: 1, sizeBytes: MB })),
        );
        const actual = await counter.runWithModelContext(model, () => counter.countMessageAsync(message));
        const actorContext = { provider: model.provider, modelId: model.modelId, model };
        const actorMessage = pdfMessage(buildPdf({ pages: 1, sizeBytes: MB }));
        const actorActual = await counter.runWithModelContext(actorContext, () =>
          counter.countMessageAsync(actorMessage),
        );
        expect(fetchMock).not.toHaveBeenCalled();
        expect(actual).toBe(expected);
        expect(actorActual).toBe(expected);
      });

      it('still counts PDFs at the provider endpoint for a direct router model', async () => {
        vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-google-key');
        const fetchMock = vi.fn().mockResolvedValue({ ok: true, json: async () => ({ totalTokens: 777 }) });
        globalThis.fetch = fetchMock as typeof fetch;
        const model = new ModelRouterLanguageModel('google/gemini-2.5-flash');
        const counter = new TokenCounter();
        await counter.runWithModelContext({ provider: model.provider, modelId: model.modelId, model }, () =>
          counter.countMessageAsync(pdfMessage(buildPdf({ pages: 1, sizeBytes: MB }))),
        );
        expect(fetchMock).toHaveBeenCalledTimes(1);
        expect(fetchMock.mock.calls[0]![0]).toContain('gemini-2.5-flash:countTokens');
      });

      it('invalidates persisted v8 PDF local-fallback estimates', async () => {
        vi.stubEnv('GOOGLE_GENERATIVE_AI_API_KEY', 'test-google-key');
        globalThis.fetch = vi.fn().mockResolvedValue({ ok: false }) as typeof fetch;
        const model = 'google/gemini-2.5-flash';
        const message = pdfMessage(buildPdf({ pages: 1, sizeBytes: MB }));
        await new TokenCounter({ model }).countMessageAsync(message);
        const part = message.content.parts[0];
        const cache = part.providerMetadata.mastra.tokenEstimate;
        const entries = cache.key ? [cache] : Object.values(cache);
        for (const entry of entries as any[]) {
          entry.v = 8;
          entry.source = 'v8:tokenx';
          entry.tokens = 52_341;
        }
        const persisted = JSON.parse(JSON.stringify(message));
        const fresh = await new TokenCounter({ model }).countMessageAsync(
          pdfMessage(buildPdf({ pages: 1, sizeBytes: MB })),
        );
        expect(await new TokenCounter({ model }).countMessageAsync(persisted)).toBe(fresh);
      });

      it('reads the provider and model after a mastra/ or openrouter/ prefix', () => {
        const contextOf = (model: string | { provider: string; modelId: string }) =>
          new TokenCounter({ model })['getModelContext']();

        expect(contextOf('mastra/openai/gpt-5')).toEqual({ provider: 'openai', modelId: 'gpt-5', gateway: 'mastra' });
        expect(contextOf('openrouter/anthropic/claude-sonnet-4.5')).toEqual({
          provider: 'anthropic',
          modelId: 'claude-sonnet-4.5',
          gateway: 'openrouter',
        });
        expect(contextOf({ provider: 'openrouter', modelId: 'google/gemini-2.5-flash' })).toEqual({
          provider: 'google',
          modelId: 'gemini-2.5-flash',
          gateway: 'openrouter',
        });
        // Without a second segment there is no provider to read, so the gateway name stays.
        expect(contextOf('openrouter/auto')).toEqual({ provider: 'openrouter', modelId: 'auto' });
        expect(contextOf('openai/gpt-5')).toEqual({ provider: 'openai', modelId: 'gpt-5' });
      });

      it('falls back to a bounded size-based page guess when the PDF cannot be read', () => {
        const unreadable = createMessage({
          format: 2,
          parts: [
            {
              type: 'file',
              data: `data:application/pdf;base64,${randomBytes(MB).toString('base64')}`,
              mimeType: 'application/pdf',
              filename: 'broken.pdf',
            },
          ],
        });

        const tokens = new TokenCounter().countMessage(unreadable);

        // ~10 assumed pages, far below the old bytes/4 count of ~262K.
        expect(tokens).toBeGreaterThan(5_000);
        expect(tokens).toBeLessThan(20_000);
      });

      it('persists the PDF page count on the part so later counts skip parsing', () => {
        const part: Record<string, any> = {
          type: 'file',
          data: `data:application/pdf;base64,${buildPdf({ pages: 3, sizeBytes: 50_000 }).toString('base64')}`,
          mimeType: 'application/pdf',
          filename: 'drawing.pdf',
        };
        const message = createMessage({ format: 2, parts: [part] });
        const first = new TokenCounter().countMessage(message);

        expect(part.providerMetadata.mastra.pdfPageCount).toBe(3);

        // A persisted count wins over the bytes, so the stored value is what gets used.
        part.providerMetadata.mastra.pdfPageCount = 6;
        delete part.providerMetadata.mastra.tokenEstimate;
        const second = new TokenCounter().countMessage(message);

        expect(second - first).toBe(3 * 1300);
      });

      it('recomputes PDF estimates that were cached by the old bytes-based estimator', () => {
        const pdf = buildPdf({ pages: 1, sizeBytes: MB });
        const part: Record<string, any> = {
          type: 'file',
          data: `data:application/pdf;base64,${pdf.toString('base64')}`,
          mimeType: 'application/pdf',
          filename: 'drawing.pdf',
        };
        const message = createMessage({ format: 2, parts: [part] });
        const counter = new TokenCounter();
        counter.countMessage(message);

        // Rewrite the stored entry to look like one persisted by the bytes/4 estimator.
        const entry = getCachedEstimateByKind(part, 'non-image-file');
        const legacyPayload = JSON.stringify({
          kind: 'non-image-file',
          provider: 'fallback',
          modelId: null,
          estimator: 'bytes',
          source: 'data-uri',
          sizeBytes: pdf.length,
          mimeType: 'application/pdf',
          filename: 'drawing.pdf',
        });
        const legacyKey = entry.key.replace(/[0-9a-f]{64}$/, createHash('sha256').update(legacyPayload).digest('hex'));
        part.providerMetadata.mastra.tokenEstimate = { ...entry, key: legacyKey, tokens: 262_144 };

        const recount = new TokenCounter().countMessage(message);

        expect(recount).toBeLessThan(5_000);
      });
    });

    // The local/sync counting path used to count only the descriptor JSON
    // (~8 tokens) for inline file bodies, so the Observational Memory
    // threshold never tripped on large attachments. Local counting now
    // estimates token cost from the attachment's contents and mime type
    // (page count for PDFs) so large inline files are reflected in OM and
    // context budgets.
    // (countMessagesAsync() can still use provider token-count endpoints
    // for supported providers; this only improves the local fallback.)
    it('counts an inline PDF body instead of only the file descriptor', () => {
      const counter = new TokenCounter();
      const uploadedPdfMessage = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: `data:application/pdf;base64,${'a'.repeat(200000)}`,
            mimeType: 'application/pdf',
            filename: 'floorplan.pdf',
          },
        ],
      });

      const uploadedPdfTokens = counter.countMessage(uploadedPdfMessage);

      // 200_000 base64 chars decodes to ~150_000 bytes with no readable page
      // tree, so two pages are assumed: ~2_600 tokens, well above the
      // ~8-token descriptor estimate that used to be returned.
      expect(uploadedPdfTokens).toBeGreaterThan(1_000);
    });

    it('scales local non-image file estimates with byte size for text mime types', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: `data:text/plain;base64,${Buffer.from('x'.repeat(40_000)).toString('base64')}`,
            mimeType: 'text/plain',
            filename: 'notes.txt',
          },
        ],
      });

      const tokens = counter.countMessage(message);

      // 40_000 bytes / 4 ≈ 10_000 tokens (well over the descriptor estimate).
      expect(tokens).toBeGreaterThan(5_000);
    });

    it('produces a smaller estimate for Google PDFs than Anthropic PDFs of the same size', () => {
      const data = `data:application/pdf;base64,${'a'.repeat(200000)}`;
      const buildMessage = () =>
        createMessage({
          format: 2,
          parts: [{ type: 'file', data, mimeType: 'application/pdf', filename: 'doc.pdf' }],
        });

      const googleCounter = new TokenCounter({
        model: { provider: 'google', modelId: 'gemini-2.5-flash' },
      });
      const anthropicCounter = new TokenCounter({
        model: { provider: 'anthropic', modelId: 'claude-3-5-sonnet' },
      });

      const googleTokens = googleCounter.countMessage(buildMessage());
      const anthropicTokens = anthropicCounter.countMessage(buildMessage());

      // Google bills PDFs at 560 tokens/page (measured with Gemini countTokens);
      // Anthropic bills at 1500–3000 tokens/page. So for the same PDF Google's
      // estimate is significantly smaller.
      expect(googleTokens).toBeLessThan(anthropicTokens);
    });

    it('normalizes mime type casing and parameters when picking the PDF heuristic', () => {
      const data = `data:application/pdf;base64,${'a'.repeat(200000)}`;
      const buildMessage = (mimeType: string) =>
        createMessage({
          format: 2,
          parts: [{ type: 'file', data, mimeType, filename: 'doc.pdf' }],
        });

      const anthropicCounter = new TokenCounter({
        model: { provider: 'anthropic', modelId: 'claude-3-5-sonnet' },
      });

      const canonical = anthropicCounter.countMessage(buildMessage('application/pdf'));
      const uppercased = new TokenCounter({
        model: { provider: 'anthropic', modelId: 'claude-3-5-sonnet' },
      }).countMessage(buildMessage('Application/PDF'));
      const parameterized = new TokenCounter({
        model: { provider: 'anthropic', modelId: 'claude-3-5-sonnet' },
      }).countMessage(buildMessage('application/pdf; charset=binary'));

      expect(uppercased).toBe(canonical);
      expect(parameterized).toBe(canonical);
    });

    it('reuses cached local non-image file estimates across fresh TokenCounter instances', () => {
      const part: Record<string, any> = {
        type: 'file',
        data: `data:application/pdf;base64,${'a'.repeat(200000)}`,
        mimeType: 'application/pdf',
        filename: 'cached.pdf',
      };
      const message = createMessage({ format: 2, parts: [part] });

      const first = new TokenCounter().countMessage(message);
      const cachedAfterFirst = part.providerMetadata?.mastra?.tokenEstimate;
      const second = new TokenCounter().countMessage(message);

      expect(second).toBe(first);
      // The byte-size estimate is persisted under the new 'non-image-file'
      // cache source so subsequent counters re-use it without recomputing.
      expect(cachedAfterFirst).toBeDefined();
    });

    // Pipelines that strip the real binary payload before persistence (e.g.
    // uploading to cloud storage and leaving a hidden reference token in the
    // `data` field) cannot rely on the on-device file size. They can stamp an
    // authoritative estimate via `providerMetadata.mastra.tokenEstimate` so
    // Observational Memory thresholds and context budgets account for it.
    it('honors a client-supplied tokenEstimate on non-image file parts', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: 'storage://bucket/abc123',
            mimeType: 'application/pdf',
            filename: 'real-on-cloud.pdf',
            providerMetadata: {
              mastra: {
                tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: 25_000 },
              },
            },
          },
        ],
      });

      const tokens = counter.countMessage(message);

      expect(tokens).toBeGreaterThanOrEqual(25_000);
    });

    it('honors a client-supplied tokenEstimate on image parts', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image: new URL('https://example.com/cloud-ref.png'),
            providerMetadata: {
              mastra: {
                tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: 5_000 },
              },
            },
          },
        ],
      });

      const tokens = counter.countMessage(message);

      expect(tokens).toBeGreaterThanOrEqual(5_000);
    });

    it('preserves a client-supplied tokenEstimate across repeated counts', () => {
      const part: Record<string, any> = {
        type: 'file',
        data: 'storage://bucket/abc123',
        mimeType: 'application/pdf',
        filename: 'real-on-cloud.pdf',
        providerMetadata: {
          mastra: {
            tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: 42_000 },
          },
        },
      };
      const message = createMessage({ format: 2, parts: [part] });

      const first = new TokenCounter().countMessage(message);
      const second = new TokenCounter().countMessage(message);

      expect(second).toBe(first);
      const cache = part.providerMetadata.mastra.tokenEstimate;
      const clientEntry =
        cache?.source === 'client' ? cache : Object.values(cache).find((entry: any) => entry?.source === 'client');
      expect(clientEntry).toMatchObject({ source: 'client', tokens: 42_000 });
    });

    it('falls back to the default estimator when the client tokenEstimate is invalid', () => {
      const buildMessage = (tokens: unknown) =>
        createMessage({
          format: 2,
          parts: [
            {
              type: 'file',
              data: `data:application/pdf;base64,${'a'.repeat(200000)}`,
              mimeType: 'application/pdf',
              filename: 'with-invalid-estimate.pdf',
              providerMetadata: {
                mastra: {
                  tokenEstimate: { v: 0, source: 'client', key: 'client', tokens },
                },
              },
            },
          ],
        });

      const baseline = new TokenCounter().countMessage(
        createMessage({
          format: 2,
          parts: [
            {
              type: 'file',
              data: `data:application/pdf;base64,${'a'.repeat(200000)}`,
              mimeType: 'application/pdf',
              filename: 'with-invalid-estimate.pdf',
            },
          ],
        }),
      );

      const counter = new TokenCounter();
      const nan = counter.countMessage(buildMessage(Number.NaN));
      const negative = counter.countMessage(buildMessage(-1));
      const nonNumeric = counter.countMessage(buildMessage('lots'));

      // Invalid values fall through to the framework auto-estimator, not the
      // raw stringified value the caller supplied.
      expect(nan).toBe(baseline);
      expect(negative).toBe(baseline);
      expect(nonNumeric).toBe(baseline);
    });

    it('does not call provider fetches when a client tokenEstimate is present', async () => {
      vi.stubEnv('OPENAI_API_KEY', 'test-openai-key');
      const fetchMock = vi.fn();
      globalThis.fetch = fetchMock as typeof fetch;

      const counter = new TokenCounter({ model: 'openai/gpt-4o' });
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'file',
            data: 'storage://bucket/abc123',
            mimeType: 'application/pdf',
            filename: 'real-on-cloud.pdf',
            providerMetadata: {
              mastra: {
                tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: 25_000 },
              },
            },
          },
        ],
      });

      const tokens = await counter.countMessageAsync(message);

      expect(tokens).toBeGreaterThanOrEqual(25_000);
      expect(fetchMock).not.toHaveBeenCalled();
    });

    it('ignores client tokenEstimate on non-attachment parts (text/tool-invocation)', async () => {
      const counter = new TokenCounter();
      const text = 'hello world';
      const baselineMessage = createMessage({
        format: 2,
        parts: [{ type: 'text', text }],
      });
      const baseline = counter.countMessage(baselineMessage);

      const messageWithBogusEstimate = createMessage({
        format: 2,
        parts: [
          {
            type: 'text',
            text,
            providerMetadata: {
              mastra: {
                tokenEstimate: { v: 0, source: 'client', key: 'client', tokens: 999_999 },
              },
            },
          } as any,
        ],
      });

      const sync = counter.countMessage(messageWithBogusEstimate);
      const async_ = await counter.countMessageAsync(messageWithBogusEstimate);

      expect(sync).toBe(baseline);
      expect(async_).toBe(baseline);
      expect(sync).toBeLessThan(500);
    });

    it('reuses cached image estimates across repeated counts', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'image', image: new URL('https://example.com/cached.png') }],
      });

      const first = counter.countMessage(message);
      const firstEntry = message.content.parts[0].providerMetadata?.mastra?.tokenEstimate;
      const second = counter.countMessage(message);
      const secondEntry = message.content.parts[0].providerMetadata?.mastra?.tokenEstimate;

      expect(second).toBe(first);
      expect(secondEntry).toEqual(firstEntry);
    });

    it('changes image estimates when resolved model context changes', () => {
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image: new URL('https://example.com/high-detail.png'),
            providerOptions: {
              openai: {
                detail: 'high',
              },
            },
            providerMetadata: {
              mastra: {
                imageDimensions: {
                  width: 1024,
                  height: 1024,
                },
              },
            },
          },
        ],
      });

      const defaultCounter = new TokenCounter({ model: 'openai/gpt-4o' });
      const miniCounter = new TokenCounter({ model: 'openai/gpt-4o-mini' });

      const defaultTokens = defaultCounter.countMessage(message);
      const defaultCache = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;
      const defaultCachedEntry = (Object.values(defaultCache).find((entry: any) => entry?.tokens === 765) ??
        defaultCache) as any;

      const miniTokens = miniCounter.countMessage(message);
      const miniCache = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;
      const miniCachedEntry = Object.values(miniCache).find((entry: any) => entry?.tokens === 25501) as any;

      expect(defaultTokens).toBeGreaterThan(765);
      expect(defaultCachedEntry.tokens).toBe(765);
      expect(miniTokens).toBeGreaterThan(defaultTokens);
      expect(miniCachedEntry?.tokens).toBe(25501);
      expect(miniCachedEntry?.key).not.toBe(defaultCachedEntry.key);
    });

    it('uses google media resolution when the provider is google', () => {
      const counter = new TokenCounter({
        model: { provider: 'google', modelId: 'gemini-3-flash-preview' },
      });
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image: new URL('https://example.com/diagram.png'),
            providerOptions: {
              google: {
                mediaResolution: 'medium',
              },
            },
          },
        ],
      });

      counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(cachedEntry.tokens).toBe(560);
    });

    it('uses anthropic image sizing when the provider is anthropic even if the model id looks openai-ish', () => {
      const counter = new TokenCounter({
        model: { provider: 'anthropic', modelId: 'gpt-4o' },
      });
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image: new URL('https://example.com/reference-board.png'),
            providerMetadata: {
              mastra: {
                imageDimensions: {
                  width: 750,
                  height: 750,
                },
              },
            },
          },
        ],
      });

      counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(cachedEntry.tokens).toBe(750);
    });

    it('uses legacy google tiling for pre-gemini-3 google models', () => {
      const counter = new TokenCounter({
        model: { provider: 'google', modelId: 'gemini-2.5-flash' },
      });
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'image',
            image: new URL('https://example.com/map.png'),
            providerMetadata: {
              mastra: {
                imageDimensions: {
                  width: 769,
                  height: 769,
                },
              },
            },
          },
        ],
      });

      counter.countMessage(message);
      const cachedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate;

      expect(cachedEntry.tokens).toBe(1032);
    });
  });

  describe('reasoning token accounting', () => {
    const createBaseline = () =>
      createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Pip.' }],
      });

    const createReasoningMessage = (part: any) =>
      createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Pip.' }, part],
      });

    it.each([
      {
        name: 'top-level reasoning text',
        part: { type: 'reasoning', reasoning: 'Weigh the options first.' },
        expectedPayload: 'Weigh the options first.',
      },
      {
        name: 'legacy text with detail text ignored',
        part: {
          type: 'reasoning',
          reasoning: '',
          text: 'Legacy reasoning text.',
          details: [{ type: 'text', text: 'Mirrored detail text.' }],
        },
        expectedPayload: 'Legacy reasoning text.',
      },
      {
        name: 'multiple signed reasoning text details',
        part: {
          type: 'reasoning',
          reasoning: '',
          text: '',
          details: [
            { type: 'text', text: 'First detail.', signature: 'sig-1' },
            { type: 'text', text: 'Second detail.', signature: 'sig-2' },
          ],
        },
        expectedPayload: 'First detail.\nSecond detail.',
      },
      {
        name: 'multiple redacted reasoning details',
        part: {
          type: 'reasoning',
          reasoning: '',
          details: [
            { type: 'redacted', data: 'redacted-one' },
            { type: 'redacted', data: 'redacted-two' },
          ],
        },
        expectedPayload: 'redacted-one\nredacted-two',
      },
      {
        name: 'reasoning text with redacted data',
        part: {
          type: 'reasoning',
          reasoning: 'Visible reasoning text.',
          details: [{ type: 'redacted', data: 'redacted-reasoning-data' }],
        },
        expectedPayload: 'Visible reasoning text.\nredacted-reasoning-data',
      },
      {
        name: 'mirrored reasoning, legacy text, and detail text',
        part: {
          type: 'reasoning',
          reasoning: 'Count this representation once.',
          text: 'Count this representation once.',
          details: [{ type: 'text', text: 'Count this representation once.' }],
        },
        expectedPayload: 'Count this representation once.',
      },
    ])('counts $name once with sync/async parity', async ({ part, expectedPayload }) => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o-mini' });
      const message = createReasoningMessage(part);
      const withoutReasoning = counter.countMessage(createBaseline());

      const withReasoning = counter.countMessage(message);
      expect(withReasoning).toBe(withoutReasoning + counter.countString(expectedPayload));
      expect(await counter.countMessageAsync(message)).toBe(withReasoning);
      expect(getCachedEstimateByKind(part, 'reasoning')?.tokens).toBe(counter.countString(expectedPayload));
    });

    it.each([
      {
        name: 'empty top-level and legacy text',
        part: { type: 'reasoning', reasoning: '', text: '' },
      },
      {
        name: 'missing text and empty details',
        part: { type: 'reasoning', details: [] },
      },
      {
        name: 'empty detail text and redacted data',
        part: {
          type: 'reasoning',
          details: [
            { type: 'text', text: '' },
            { type: 'redacted', data: '' },
          ],
        },
      },
    ])('keeps $name zero-cost and uncached', async ({ part }) => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o-mini' });
      const message = createReasoningMessage(part);
      const withoutReasoning = counter.countMessage(createBaseline());

      expect(counter.countMessage(message)).toBe(withoutReasoning);
      expect(await counter.countMessageAsync(message)).toBe(withoutReasoning);
      expect(part.providerMetadata?.mastra?.tokenEstimate).toBeUndefined();
    });

    it('counts the issue reproduction reasoning payload instead of returning a zero delta', () => {
      const counter = new TokenCounter({ model: 'openai/gpt-4o-mini' });
      const reasoning = 'The user wants a short answer; weigh the options first. '.repeat(400);
      expect(reasoning).toHaveLength(22_400);

      const withoutReasoning = counter.countMessages([createBaseline()]);
      const withReasoning = counter.countMessages([
        createReasoningMessage({
          type: 'reasoning',
          reasoning,
          text: reasoning,
          details: [{ type: 'text', text: reasoning }],
        }),
      ]);

      expect(withReasoning).toBeGreaterThan(withoutReasoning);
      expect(withReasoning).toBe(withoutReasoning + counter.countString(reasoning));
    });
  });

  describe('token estimate cache', () => {
    it('writes and reuses part-level token estimates on text parts across repeated counts', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Hello from cached text part' }],
      });

      const first = counter.countMessage(message);
      expect(first).toBeGreaterThan(0);
      const firstEntry = message.content.parts[0].providerMetadata?.mastra?.tokenEstimate;
      expect(firstEntry).toBeTruthy();

      const second = counter.countMessage(message);
      const secondEntry = message.content.parts[0].providerMetadata?.mastra?.tokenEstimate;

      expect(second).toBe(first);
      expect(secondEntry).toEqual(firstEntry);

      const reloaded = {
        ...JSON.parse(JSON.stringify(message)),
        createdAt: new Date(message.createdAt),
      };

      const third = counter.countMessage(reloaded as any);
      const thirdEntry = reloaded.content.parts[0].providerMetadata?.mastra?.tokenEstimate;

      expect(third).toBe(first);
      expect(thirdEntry).toEqual(firstEntry);
      expect(reloaded.content.parts[0].providerMetadata?.mastra?.tokenEstimate).toBeTruthy();
    });

    it('ignores stale cache entries when the cache key no longer matches', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Original text payload' }],
      });

      counter.countMessage(message);
      const firstEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;

      message.content.parts[0].text = 'Mutated text payload with different size and tokens';
      const recounted = counter.countMessage(message);
      const secondEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;

      expect(recounted).toBeGreaterThan(0);
      expect(secondEntry).toBeTruthy();
      expect(secondEntry.key).not.toBe(firstEntry.key);
      expect(secondEntry.tokens).not.toBe(firstEntry.tokens);
    });

    it('recomputes when version or source markers mismatch', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Version source mismatch sample text' }],
      });

      counter.countMessage(message);
      const entry = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;

      message.content.parts[0].providerMetadata.mastra.tokenEstimate = {
        ...entry,
        v: entry.v + 1,
      };
      // A fresh counter, because the same counter remembers its count for an unchanged part.
      new TokenCounter().countMessage(message);
      const versionRefreshed = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;
      expect(versionRefreshed.v).toBe(entry.v);

      message.content.parts[0].providerMetadata.mastra.tokenEstimate = {
        ...versionRefreshed,
        source: `${versionRefreshed.source}-mismatch`,
      };
      new TokenCounter().countMessage(message);
      const sourceRefreshed = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;
      expect(sourceRefreshed.source).toBe(entry.source);
    });

    it('uses a stable estimator-scoped cache source', () => {
      const message = createMessage({
        format: 2,
        parts: [{ type: 'text', text: 'Same payload, stable estimator identity' }],
      });

      const firstCounter = new TokenCounter();
      firstCounter.countMessage(message);
      const firstEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;

      const secondCounter = new TokenCounter();
      secondCounter.countMessage(message);

      const refreshedEntry = message.content.parts[0].providerMetadata.mastra.tokenEstimate as any;
      expect(refreshedEntry.source).toBe(firstEntry.source);
      expect(refreshedEntry.source).toContain('tokenx');
    });

    it('keeps data-* skipped/uncached while caching eligible text and reasoning parts', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          { type: 'text', text: 'count me' },
          { type: 'data-om-activation', data: { x: 1 } },
          { type: 'reasoning', text: 'include this reasoning' },
        ],
      });

      counter.countMessage(message);

      expect(message.content.parts[0].providerMetadata?.mastra?.tokenEstimate).toBeTruthy();
      expect(message.content.parts[1].providerMetadata?.mastra?.tokenEstimate).toBeUndefined();
      expect(getCachedEstimateByKind(message.content.parts[2], 'reasoning')?.tokens).toBe(
        counter.countString('include this reasoning'),
      );
    });

    it('counts step-start parts as zero and stores no estimate on them', () => {
      const counter = new TokenCounter();
      const withSteps = createMessage({
        format: 2,
        parts: [{ type: 'step-start' }, { type: 'text', text: 'count me' }, { type: 'step-start' }],
      });
      const withoutSteps = createMessage({ format: 2, parts: [{ type: 'text', text: 'count me' }] });

      expect(counter.countMessage(withSteps)).toBe(counter.countMessage(withoutSteps));

      expect(withSteps.content.parts[0].providerMetadata?.mastra?.tokenEstimate).toBeUndefined();
      expect(withSteps.content.parts[2].providerMetadata?.mastra?.tokenEstimate).toBeUndefined();
      expect(withSteps.content.parts[1].providerMetadata?.mastra?.tokenEstimate).toBeTruthy();
    });

    it('caches string-content fallback on content.metadata.mastra', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        content: 'Legacy string content path for fallback caching',
      });

      const first = counter.countMessage(message);
      expect(first).toBeGreaterThan(0);
      expect(message.content.metadata?.mastra?.tokenEstimate).toBeTruthy();

      const cachedEntry = message.content.metadata.mastra.tokenEstimate;
      const second = counter.countMessage(message);

      expect(second).toBe(first);
      expect(message.content.metadata.mastra.tokenEstimate).toEqual(cachedEntry);
    });

    it('keeps overhead dynamic even when part payloads are cached', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'call',
              toolCallId: 'tool-1',
              toolName: 'lookup',
              args: { q: 'weather in sf' },
            },
          },
        ],
      });

      const initial = counter.countMessage(message);
      const stable = counter.countMessage(message);
      expect(stable).toBe(initial);

      message.content.parts.push({
        type: 'tool-invocation',
        toolInvocation: {
          state: 'result',
          toolCallId: 'tool-1',
          toolName: 'lookup',
          args: { q: 'weather in sf' },
          result: { answer: 'sunny' },
        },
      });

      const withToolResult = counter.countMessage(message);
      const withToolResultAgain = counter.countMessage(message);

      expect(withToolResult).not.toBe(initial);
      expect(withToolResultAgain).toBe(withToolResult);
    });

    it('prefers stored mastra.modelOutput over raw tool results for token counting', async () => {
      const counter = new TokenCounter();
      const args = { q: 'weather in sf' };
      const rawResult = {
        longPayload: Array.from({ length: 200 }, (_, i) => `entry-${i}-${'very-large-result-'.repeat(5)}`),
      };

      const weatherTool = {
        execute: async (_args: Record<string, unknown>) => rawResult,
        toModelOutput: async (output: unknown) => {
          const entryCount = (output as { longPayload: string[] }).longPayload.length;
          return { type: 'text', value: `sunny, 72°F (${entryCount} entries summarized)` };
        },
      };

      const executedResult = await weatherTool.execute(args);
      const withoutModelOutput = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'lookup',
              args,
              result: executedResult,
            },
          },
        ],
      });

      const withModelOutput = createMessage({
        format: 2,
        parts: [
          await createToolResultPartFromExecutedTool({
            toolName: 'lookup',
            args,
            execute: weatherTool.execute,
            toModelOutput: weatherTool.toModelOutput,
          }),
        ],
      });

      const rawResultTokens = counter.countMessage(withoutModelOutput);
      const modelOutputTokens = counter.countMessage(withModelOutput);

      expect(modelOutputTokens).toBeLessThan(rawResultTokens);
    });

    it('counts the raw tool result when stored mastra.modelOutput is null', () => {
      const counter = new TokenCounter();
      const result = { longPayload: Array.from({ length: 200 }, (_, i) => `entry-${i}`) };
      const toolPart = {
        type: 'tool-invocation' as const,
        toolInvocation: { state: 'result' as const, toolCallId: 'tool-1', toolName: 'bg', args: {}, result },
      };

      const withoutMetadata = createMessage({ format: 2, parts: [toolPart] });
      const withNullModelOutput = createMessage({
        format: 2,
        parts: [{ ...toolPart, providerMetadata: { mastra: { modelOutput: null } } }],
      });

      expect(counter.countMessage(withNullModelOutput)).toBe(counter.countMessage(withoutMetadata));
    });

    it('counts stored multimodal tool modelOutput as media instead of base64 JSON text', () => {
      const counter = new TokenCounter();
      const modelOutput = {
        type: 'content',
        value: [
          { type: 'text', text: 'Calculator screenshot' },
          { type: 'image-data', data: 'a'.repeat(200_000), mediaType: 'image/png' },
        ],
      };
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'cua_screenshot',
              result: { content: [{ type: 'image', data: 'a'.repeat(200_000), mimeType: 'image/png' }] },
            },
            providerMetadata: {
              mastra: { modelOutput },
            },
          },
        ],
      });

      const tokens = counter.countMessage(message);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-multimodal-content');

      expect(tokens).toBeLessThan(2_000);
      expect(estimate.key).toContain('tool-result-multimodal-content');
      expect(estimate.tokens).toBeLessThan(counter.countString(JSON.stringify(modelOutput)));
    });

    it('reuses multimodal tool result counts while the part and result are unchanged', () => {
      const counter = new TokenCounter();
      const estimateImageTokensSpy = vi.spyOn(counter as any, 'estimateImageTokens');
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'cua_screenshot',
              result: {
                content: [
                  { type: 'text', text: 'Calculator screenshot' },
                  { type: 'image', data: 'a'.repeat(200_000), mimeType: 'image/png' },
                ],
              },
            },
          },
        ],
      });

      const firstCount = counter.countMessage(message);
      const secondCount = counter.countMessage(message);

      expect(secondCount).toBe(firstCount);
      expect(estimateImageTokensSpy).toHaveBeenCalledTimes(1);
    });

    it('reuses the stored multimodal estimate after the message is reloaded from storage', () => {
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'view',
              result: {
                content: [
                  { type: 'text', text: 'Screenshot' },
                  { type: 'image', data: 'a'.repeat(200_000), mimeType: 'image/png' },
                ],
              },
            },
          },
        ],
      });
      const firstCount = new TokenCounter({ model: 'openai/gpt-4o' }).countMessage(message);

      const reloaded = JSON.parse(JSON.stringify(message));
      const sameModelCounter = new TokenCounter({ model: 'openai/gpt-4o' });
      const sameModelSpy = vi.spyOn(sameModelCounter as any, 'estimateImageTokens');
      expect(sameModelCounter.countMessage(reloaded)).toBe(firstCount);
      expect(sameModelSpy).not.toHaveBeenCalled();

      const otherModelCounter = new TokenCounter({ model: 'anthropic/claude-sonnet-4-5' });
      const otherModelSpy = vi.spyOn(otherModelCounter as any, 'estimateImageTokens');
      otherModelCounter.countMessage(JSON.parse(JSON.stringify(message)));
      expect(otherModelSpy).toHaveBeenCalledTimes(1);
    });

    it('recounts multimodal tool results mutated in place', () => {
      const counter = new TokenCounter();
      const estimateImageTokensSpy = vi.spyOn(counter as any, 'estimateImageTokens');
      const result = {
        content: [
          { type: 'text', text: 'Calculator screenshot' },
          { type: 'image', data: 'a'.repeat(200_000), mimeType: 'image/png' },
        ],
      };
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'cua_screenshot',
              result,
            },
          },
        ],
      });

      const firstCount = counter.countMessage(message);
      result.content[0]!.text += ' with additional details '.repeat(100);
      const secondCount = counter.countMessage(message);

      expect(secondCount).toBeGreaterThan(firstCount);
      expect(estimateImageTokensSpy).toHaveBeenCalledTimes(2);
    });

    it('counts raw MCP multimodal tool results as media instead of base64 JSON text', () => {
      const counter = new TokenCounter();
      const rawResultWithoutMalformed = {
        content: [
          { type: 'text', text: 'Calculator screenshot' },
          { type: 'image', data: 'a'.repeat(200_000), mimeType: 'image/png' },
        ],
      };
      const rawResult = {
        content: [...rawResultWithoutMalformed.content, { type: 'audio', mimeType: 'audio/wav' }],
      };
      const createScreenshotMessage = (result: unknown) =>
        createMessage({
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'tool-1',
                toolName: 'cua_screenshot',
                result,
              },
            },
          ],
        });
      const message = createScreenshotMessage(rawResult);
      const messageWithoutMalformed = createScreenshotMessage(rawResultWithoutMalformed);

      const tokens = counter.countMessage(message);
      const tokensWithoutMalformed = counter.countMessage(messageWithoutMalformed);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-multimodal-content');

      expect(tokens).toBeGreaterThan(tokensWithoutMalformed);
      expect(tokens).toBeLessThan(2_000);
      expect(estimate.key).toContain('tool-result-multimodal-content');
      expect(estimate.tokens).toBeLessThan(counter.countString(JSON.stringify(rawResult)));
    });

    it('honors client-supplied tokenEstimate on raw MCP multimodal content parts', () => {
      const counter = new TokenCounter();
      const createCloudResult = (withClientEstimates: boolean) => ({
        content: [
          { type: 'text', text: 'Cloud-hosted multimodal result' },
          {
            type: 'image',
            data: 'storage://bucket/screenshot-ref',
            mimeType: 'image/png',
            ...(withClientEstimates
              ? {
                  providerMetadata: {
                    mastra: {
                      tokenEstimate: { v: 0, source: 'client', key: 'client-image', tokens: 5_000 },
                    },
                  },
                }
              : {}),
          },
          {
            type: 'audio',
            data: 'storage://bucket/audio-ref',
            mimeType: 'audio/wav',
            ...(withClientEstimates
              ? {
                  providerMetadata: {
                    mastra: {
                      tokenEstimate: { v: 0, source: 'client', key: 'client-audio', tokens: 7_000 },
                    },
                  },
                }
              : {}),
          },
        ],
      });
      const createToolResultMessage = (result: unknown) =>
        createMessage({
          format: 2,
          parts: [
            {
              type: 'tool-invocation',
              toolInvocation: {
                state: 'result',
                toolCallId: 'tool-1',
                toolName: 'cloud_multimodal_tool',
                result,
              },
            },
          ],
        });
      const withClientEstimates = createToolResultMessage(createCloudResult(true));
      const withoutClientEstimates = createToolResultMessage(createCloudResult(false));

      const estimatedTokens = counter.countMessage(withClientEstimates);
      const fallbackTokens = counter.countMessage(withoutClientEstimates);
      const estimate = getCachedEstimateByKind(withClientEstimates.content.parts[0], 'tool-result-multimodal-content');

      expect(estimatedTokens).toBeGreaterThanOrEqual(12_000);
      expect(estimatedTokens).toBeGreaterThan(fallbackTokens);
      expect(estimate.key).toContain('tool-result-multimodal-content');
      expect(estimate.tokens).toBeGreaterThanOrEqual(12_000);
    });

    it('recomputes tool-result estimates when stored modelOutput changes', async () => {
      const counter = new TokenCounter();
      const args = { q: 'weather in sf' };
      const weatherTool = {
        execute: async (_args: Record<string, unknown>) => ({
          longPayload: Array.from({ length: 200 }, (_, i) => `entry-${i}-${'very-large-result-'.repeat(5)}`),
        }),
        toModelOutput: async () => ({ type: 'text', value: 'brief output' }),
      };

      const message = createMessage({
        format: 2,
        parts: [
          await createToolResultPartFromExecutedTool({
            toolName: 'lookup',
            args,
            execute: weatherTool.execute,
            toModelOutput: weatherTool.toModelOutput,
          }),
        ],
      });

      const first = counter.countMessage(message);
      const firstEstimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-model-output-json');

      message.content.parts[0].providerMetadata.mastra.modelOutput = {
        type: 'text',
        value: 'expanded output '.repeat(40),
      };

      const second = counter.countMessage(message);
      const secondEstimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-model-output-json');

      expect(second).toBeGreaterThan(first);
      expect(secondEstimate.key).not.toBe(firstEstimate.key);
    });

    it('sanitizes and truncates raw tool results while counting tokens', () => {
      const counter = new TokenCounter();
      const message = createMessage({
        format: 2,
        parts: [
          {
            type: 'tool-invocation',
            toolInvocation: {
              state: 'result',
              toolCallId: 'tool-1',
              toolName: 'web_search_20250305',
              args: { q: 'search query' },
              result: {
                encryptedContent: 'z'.repeat(10000),
                snippet: 'result '.repeat(5000),
              },
            },
          },
        ],
      });

      const tokens = counter.countMessage(message);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-json');

      expect(tokens).toBeGreaterThan(0);
      expect(estimate?.key).toContain('tool-result-json');
      expect(estimate?.tokens).toBeLessThan(
        counter.countString(JSON.stringify(message.content.parts[0].toolInvocation.result)),
      );
    });
  });

  describe('tool approval (output-denied)', () => {
    // Regression: a declined approval persists as state 'output-denied', a tool-invocation
    // state the counter did not handle and used to throw on ("Unhandled tool-invocation
    // state ..."). It now counts the denial reason like a small tool result.
    const DEFAULT_DECLINE_REASON = 'Tool call was not approved by the user';

    const createDeniedMessage = (approval?: { id: string; approved: boolean; reason?: string }) =>
      createToolInvocationMessage('output-denied', approval ? { approval } : {});

    it('counts a declined approval by its approval reason instead of throwing', () => {
      const counter = new TokenCounter();
      const reason = 'Manager rejected this lookup';
      const message = createDeniedMessage({ id: 'tool-1', approved: false, reason });

      const tokens = counter.countMessage(message);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-denied');

      expect(tokens).toBeGreaterThan(0);
      expect(estimate?.key).toContain('tool-result-denied');
      expect(estimate?.tokens).toBe(counter.countString(reason));
    });

    it('falls back to the default decline reason when approval.reason is absent', () => {
      const counter = new TokenCounter();
      const message = createDeniedMessage({ id: 'tool-1', approved: false });

      const tokens = counter.countMessage(message);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-denied');

      expect(tokens).toBeGreaterThan(0);
      expect(estimate?.key).toContain('tool-result-denied');
      expect(estimate?.tokens).toBe(counter.countString(DEFAULT_DECLINE_REASON));
    });

    it('does not throw when the output-denied invocation has no approval object at all', () => {
      const counter = new TokenCounter();
      const message = createDeniedMessage();

      expect(() => counter.countMessage(message)).not.toThrow();
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-denied');
      expect(estimate?.key).toContain('tool-result-denied');
      expect(estimate?.tokens).toBe(counter.countString(DEFAULT_DECLINE_REASON));
    });
  });

  describe('failed tools (output-error)', () => {
    it('counts the tool error instead of rejecting async message counting', async () => {
      const counter = new TokenCounter();
      const errorText = 'File not found: __intentional_missing_file_for_tool_error_test__';
      const message = createToolInvocationMessage('output-error', {
        toolName: 'view',
        args: { path: '__intentional_missing_file_for_tool_error_test__' },
        errorText,
      });

      await expect(counter.countMessagesAsync([message])).resolves.toBeGreaterThan(0);
      expect(counter.countMessage(message)).toBeGreaterThan(0);
      const estimate = getCachedEstimateByKind(message.content.parts[0], 'tool-result-error');
      expect(estimate?.key).toContain('tool-result-error');
      expect(estimate?.tokens).toBe(counter.countString(errorText));
    });
  });

  describe('persisted object-valued errorText', () => {
    const structuredError = { code: 'TOOL_FAILED', details: 'example detail '.repeat(100) };

    // Persisted rows come back from storage as plain JSON, so an object errorText survives the round trip.
    function persistedFailedToolMessage(state: 'result' | 'output-error', errorText: unknown) {
      return JSON.parse(
        JSON.stringify(
          createToolInvocationMessage(state, {
            isError: true,
            ...(state === 'result' ? { result: '' } : {}),
            errorText,
          }),
        ),
      );
    }

    it.each(['result', 'output-error'] as const)(
      'counts an object errorText in state %s like its serialized string and leaves the invocation unchanged',
      async state => {
        const control = await new TokenCounter().countMessagesAsync([
          persistedFailedToolMessage(state, JSON.stringify(structuredError, null, 2)),
        ]);

        const message = persistedFailedToolMessage(state, structuredError);
        const storedInvocation = structuredClone(message.content.parts[0].toolInvocation);

        await expect(new TokenCounter().countMessagesAsync([message])).resolves.toBe(control);
        expect(message.content.parts[0].toolInvocation).toEqual(storedInvocation);
        expect(message.content.parts[0].toolInvocation.errorText).toEqual(structuredError);
      },
    );
  });

  describe('pending approvals (approval-requested / approval-responded)', () => {
    // Regression: a conversation that waits for approval persists as state 'approval-requested',
    // and the reply to it persists as 'approval-responded'. The counter did not handle either
    // state and threw ("Unhandled tool-invocation state ..."), so observational memory could not
    // run on those threads at all.
    // TOKENS_PER_MESSAGE is private, so read it from the class to keep the expected totals below
    // exact instead of approximate.
    const TOKENS_PER_MESSAGE = (TokenCounter as unknown as { TOKENS_PER_MESSAGE: number }).TOKENS_PER_MESSAGE;
    // The counter discounts JSON tool arguments by this many tokens.
    const JSON_ARGS_DISCOUNT = 12;

    /** Payload tokens of the fixture: the role, the tool name and the JSON arguments. */
    const signatureTokens = (counter: TokenCounter) =>
      counter.countString('assistant') +
      counter.countString(TOOL_NAME) +
      counter.countString(JSON.stringify(TOOL_ARGS));

    it('counts a pending approval exactly like the tool call it holds instead of throwing', () => {
      const counter = new TokenCounter();
      const pending = createToolInvocationMessage('approval-requested');
      const call = createToolInvocationMessage('call');

      expect(counter.countMessage(pending)).toBe(
        Math.round(signatureTokens(counter) + TOKENS_PER_MESSAGE - JSON_ARGS_DISCOUNT),
      );
      expect(counter.countMessage(pending)).toBe(counter.countMessage(call));
    });

    it('charges an answered approval one extra message on top of the call it answers', async () => {
      const counter = new TokenCounter();
      const responded = createToolInvocationMessage('approval-responded', {
        approval: { id: 'tool-1', approved: true },
      });
      const expected = Math.round(signatureTokens(counter) + 2 * TOKENS_PER_MESSAGE - JSON_ARGS_DISCOUNT);

      expect(counter.countMessage(responded)).toBe(expected);
      // The async path walks the same parts, so it must reach the same total.
      await expect(counter.countMessagesAsync([responded])).resolves.toBe(counter.countMessages([responded]));
    });

    it('adds the approval reason text to an answered approval', () => {
      const counter = new TokenCounter();
      const reason = 'Manager approved this lookup for the on-call rotation';
      const withReason = createToolInvocationMessage('approval-responded', {
        approval: { id: 'tool-1', approved: true, reason },
      });

      expect(counter.countMessage(withReason)).toBe(
        Math.round(
          signatureTokens(counter) + counter.countString(reason) + 2 * TOKENS_PER_MESSAGE - JSON_ARGS_DISCOUNT,
        ),
      );
    });

    it('does not throw when the approval-responded invocation carries no approval object', () => {
      const counter = new TokenCounter();
      const message = createToolInvocationMessage('approval-responded');

      expect(counter.countMessage(message)).toBe(
        Math.round(signatureTokens(counter) + 2 * TOKENS_PER_MESSAGE - JSON_ARGS_DISCOUNT),
      );
    });

    it('reuses the cached call estimate when the invocation moves from requested to responded', () => {
      const counter = new TokenCounter();
      // MessageMerger mutates one part in place as the approval progresses, so the cache kinds
      // must not embed the state.
      const message = createToolInvocationMessage('approval-requested');
      counter.countMessage(message);
      const keysAfterRequest = Object.keys(message.content.parts[0].providerMetadata.mastra.tokenEstimate);
      // Watch the second pass only, so a re-estimate of the call signature is visible.
      const countString = vi.spyOn(TokenCounter.prototype, 'countString');

      message.content.parts[0].toolInvocation.state = 'approval-responded';
      counter.countMessage(message);
      const keysAfterResponse = Object.keys(message.content.parts[0].providerMetadata.mastra.tokenEstimate);

      expect(countString).not.toHaveBeenCalledWith(TOOL_NAME);
      expect(countString).not.toHaveBeenCalledWith(JSON.stringify(TOOL_ARGS));
      expect(keysAfterRequest.length).toBeGreaterThan(0);
      expect(keysAfterResponse).toEqual(keysAfterRequest);
    });

    it('falls back to generic serialization for invocation states written by a newer core version', async () => {
      const counter = new TokenCounter();
      const message = createToolInvocationMessage('future-state' as MastraToolInvocation['state']);

      expect(counter.countMessage(message)).toBeGreaterThan(0);
      await expect(counter.countMessagesAsync([message])).resolves.toBeGreaterThan(0);
      expect(message.content.parts[0].providerMetadata?.mastra?.tokenEstimate).toBeTruthy();
    });
  });

  describe('countObservations', () => {
    it('delegates to countString', () => {
      const counter = new TokenCounter();
      const text = 'Some observation text';
      expect(counter.countObservations(text)).toBe(counter.countString(text));
    });
  });
});
