import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import { describe, expect, it } from 'vitest';
import { MessageList } from '../../agent/message-list';
import type { MastraLanguageModel } from '../../llm/model/shared.types';
import type { ProcessLLMRequestArgs } from '../index';
import { AnthropicCacheProcessor } from './anthropic-cache';

const anthropicModel = { provider: 'anthropic.messages', modelId: 'claude-sonnet-5-5' } as MastraLanguageModel;
const openaiModel = { provider: 'openai.responses', modelId: 'gpt-5' } as MastraLanguageModel;

const oneHour = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } };
const fiveMinutes = { anthropic: { cacheControl: { type: 'ephemeral', ttl: '5m' } } };

// Memory's context, as observational memory renders it: a preamble, then each observation chunk as its
// own closed block, then what changes more often (date hints, the current task).
const MEMORY_PREAMBLE = 'The following observations block contains your memory of past conversations.';
const OLD_CHUNK = '<observations>\n- user likes tea\n</observations>';
const NEW_CHUNK = '<observations>\n- user moved to Lisbon\n</observations>';
const TASK = '<current-task>Plan the trip</current-task>';

const conversation: LanguageModelV2Prompt = [
  { role: 'user', content: [{ type: 'text', text: 'First question' }] },
  { role: 'assistant', content: [{ type: 'text', text: 'First answer' }] },
  {
    role: 'user',
    content: [
      { type: 'text', text: 'Earlier part' },
      { type: 'text', text: 'Follow-up' },
    ],
  },
];

const plainPrompt = (): LanguageModelV2Prompt => [
  { role: 'system', content: 'Instructions' },
  { role: 'system', content: 'Skills' },
  ...structuredClone(conversation),
];

/** A prompt with memory's context after the instructions, and the message list memory tagged it in. */
const memoryRequest = (hint?: 'old' | 'new') => {
  const memory = [MEMORY_PREAMBLE, OLD_CHUNK, NEW_CHUNK, TASK];
  const messageList = new MessageList();
  for (const content of memory) messageList.addSystem(content, 'observational-memory');
  const prompt: LanguageModelV2Prompt = [
    { role: 'system', content: 'Instructions' },
    { role: 'system', content: 'Skills' },
    ...memory.map(content => ({
      role: 'system' as const,
      content,
      ...(hint && content === (hint === 'old' ? OLD_CHUNK : NEW_CHUNK)
        ? { providerOptions: { mastra: { cacheBoundary: true } } }
        : {}),
    })),
    ...structuredClone(conversation),
  ];
  return { prompt, messageList };
};

const run = async (
  processor: AnthropicCacheProcessor,
  prompt: LanguageModelV2Prompt,
  options: Partial<ProcessLLMRequestArgs> = {},
) => {
  const result = await processor.processLLMRequest({
    prompt,
    model: anthropicModel,
    apiProviderId: 'anthropic.messages',
    stepNumber: 0,
    steps: [],
    state: {},
    messages: [],
    abort: (() => {
      throw new Error('abort');
    }) as never,
    retryCount: 0,
    ...options,
  } as ProcessLLMRequestArgs);
  return result && 'prompt' in result ? result.prompt : undefined;
};

/** Indexes of prompt messages that carry an Anthropic cache mark on the message or one of its parts. */
const markedIndexes = (prompt: LanguageModelV2Prompt | undefined) =>
  (prompt ?? []).flatMap((message, index) => {
    const parts: { providerOptions?: any }[] = typeof message.content === 'string' ? [message] : message.content;
    return parts.some(part => part.providerOptions?.anthropic?.cacheControl) ? [index] : [];
  });

describe('AnthropicCacheProcessor', () => {
  it('marks the last system message and the last part of the latest message with a 1h TTL by default', async () => {
    const out = await run(new AnthropicCacheProcessor(), plainPrompt());

    expect(markedIndexes(out)).toEqual([1, 4]);
    expect(out![1]!.providerOptions).toEqual(oneHour);
    const latest = out![4]!.content as any[];
    expect(latest[0].providerOptions).toBeUndefined();
    expect(latest[1].providerOptions).toEqual(oneHour);
  });

  it('passes the configured TTL through to every mark', async () => {
    const { prompt, messageList } = memoryRequest('new');
    const out = await run(new AnthropicCacheProcessor({ ttl: '5m' }), prompt, { messageList });

    expect(markedIndexes(out)).toEqual([1, 4, 5, 8]);
    expect(out![1]!.providerOptions).toEqual(fiveMinutes);
    expect(out![4]!.providerOptions).toMatchObject(fiveMinutes);
    expect(out![5]!.providerOptions).toEqual(fiveMinutes);
    expect((out![8]!.content as any[]).at(-1).providerOptions).toEqual(fiveMinutes);
  });

  it('leaves the stored messages and the incoming prompt unchanged', async () => {
    const { prompt, messageList } = memoryRequest('new');
    const before = structuredClone(prompt);

    await run(new AnthropicCacheProcessor(), prompt, { messageList });

    expect(prompt).toEqual(before);
    expect(JSON.stringify(messageList.get.all.db())).not.toContain('cacheControl');
  });

  it('marks the system message before memory context, so a memory rewrite keeps the instructions cached', async () => {
    const { prompt, messageList } = memoryRequest();
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

    // Instructions end (1), memory end (5), latest message (8), and the last chunk found by its text (4).
    expect(markedIndexes(out)).toEqual([1, 4, 5, 8]);
  });

  it("marks the chunk an older memory hints with cacheBoundary: true and no boundaryName, over the last chunk's text", async () => {
    const { prompt, messageList } = memoryRequest('old');
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

    expect(markedIndexes(out)).toEqual([1, 3, 5, 8]);
    expect(out![3]!.providerOptions).toEqual({ mastra: { cacheBoundary: true }, ...oneHour });
  });

  it('finds memory context only by the observational-memory tag, never by text an instruction could contain', async () => {
    const { prompt } = memoryRequest();
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList: new MessageList() });

    expect(markedIndexes(out)).toEqual([5, 8]);
  });

  /** Memory's hints, as it sets them on this call's prompt: `cacheBoundary: true` with the boundary's name. */
  const hint = (
    prompt: LanguageModelV2Prompt,
    index: number,
    boundaryName: 'before-observations' | 'after-observations',
  ) => {
    prompt[index] = {
      ...prompt[index]!,
      providerOptions: { mastra: { cacheBoundary: true, boundaryName } },
    } as (typeof prompt)[number];
  };

  it("marks the message memory names 'before-observations', without reading the message list", async () => {
    const { prompt } = memoryRequest();
    hint(prompt, 1, 'before-observations');
    hint(prompt, 4, 'after-observations');
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList: new MessageList() });

    expect(markedIndexes(out)).toEqual([1, 4, 5, 8]);
    expect(out![1]!.providerOptions).toEqual({
      mastra: { cacheBoundary: true, boundaryName: 'before-observations' },
      ...oneHour,
    });
  });

  it("marks the chunk memory names 'after-observations', never the 'before-observations' message, as the chunk", async () => {
    const { prompt, messageList } = memoryRequest();
    hint(prompt, 1, 'before-observations');
    hint(prompt, 3, 'after-observations');
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

    expect(markedIndexes(out)).toEqual([1, 3, 5, 8]);
  });

  it("prefers memory's 'before-observations' hint over the message list tags", async () => {
    const { prompt, messageList } = memoryRequest('new');
    hint(prompt, 0, 'before-observations');
    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

    expect(markedIndexes(out)).toEqual([0, 4, 5, 8]);
  });

  it("ignores memory's hints on Chat Completions routes", async () => {
    const { prompt } = memoryRequest('new');
    hint(prompt, 1, 'before-observations');
    const out = await run(new AnthropicCacheProcessor(), prompt, {
      apiProviderId: 'openrouter.chat',
      messageList: new MessageList(),
    });

    expect(markedIndexes(out)).toEqual([5, 8]);
  });

  it('never writes more than four marks, counting tool marks and request-level caching seen on the input step', async () => {
    const processor = new AnthropicCacheProcessor();
    const state: Record<string, unknown> = {};
    await processor.processInputStep({
      tools: { search: { providerOptions: oneHour } },
      providerOptions: {},
      state,
    } as never);
    const { prompt, messageList } = memoryRequest('new');
    const out = await run(processor, prompt, { messageList, state });

    // Tool mark + three prompt marks = four; the optional chunk mark is left out.
    expect(markedIndexes(out)).toEqual([1, 5, 8]);

    const automaticState: Record<string, unknown> = {};
    await processor.processInputStep({
      tools: {},
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      state: automaticState,
    } as never);
    const automatic = memoryRequest('new');
    const automaticOut = await run(processor, automatic.prompt, {
      messageList: automatic.messageList,
      state: automaticState,
    });
    // Request-level caching takes one slot and the last block (8), so the chunk mark (4) fits.
    expect(markedIndexes(automaticOut)).toEqual([1, 4, 5]);
  });

  it('counts tool marks only for the tools the step sends', async () => {
    const processor = new AnthropicCacheProcessor();
    const state: Record<string, unknown> = {};
    await processor.processInputStep({
      tools: {
        a: { providerOptions: oneHour },
        b: { providerOptions: oneHour },
        c: { providerOptions: oneHour },
        d: { providerOptions: oneHour },
        lookup: {},
      },
      activeTools: ['lookup'],
      providerOptions: {},
      state,
    } as never);
    const { prompt, messageList } = memoryRequest('new');
    const out = await run(processor, prompt, { messageList, state });

    // The four marked tools are not sent, so all four slots stay free for the prompt.
    expect(markedIndexes(out)).toEqual([1, 4, 5, 8]);
  });

  it('counts marks already on the prompt toward the limit', async () => {
    const { prompt, messageList } = memoryRequest('new');
    prompt[0] = { ...prompt[0]!, providerOptions: oneHour } as LanguageModelV2Prompt[number];

    const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

    expect(markedIndexes(out)).toEqual([0, 1, 5, 8]);
  });

  it('keeps every mark inside the limit, marking the end of the system prompt first', async () => {
    const processor = new AnthropicCacheProcessor();
    const state: Record<string, unknown> = {};
    await processor.processInputStep({
      tools: { search: { providerOptions: oneHour } },
      providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      state,
    } as never);
    const { prompt, messageList } = memoryRequest('new');
    prompt[0] = { ...prompt[0]!, providerOptions: oneHour } as LanguageModelV2Prompt[number];

    const out = await run(processor, prompt, { messageList, state });

    // Tool mark + automatic caching + the caller's mark leave one: the last system message gets it.
    expect(markedIndexes(out)).toEqual([0, 5]);
  });

  it('marks only the last system message and the latest message on Chat Completions routes', async () => {
    // Core merges leading system messages into one for `*.chat` and skips the merge when an earlier one carries
    // providerOptions, so only the last system message may hold a mark.
    const { prompt, messageList } = memoryRequest();
    const out = await run(new AnthropicCacheProcessor(), prompt, {
      messageList,
      apiProviderId: 'openrouter.chat',
      model: { provider: 'openrouter', modelId: 'anthropic/claude-sonnet-5.5' } as MastraLanguageModel,
    });

    expect(markedIndexes(out)).toEqual([5, 8]);
  });

  it('marks Anthropic models routed through a gateway by model id', async () => {
    const out = await run(new AnthropicCacheProcessor(), plainPrompt(), {
      apiProviderId: undefined,
      model: { provider: 'mastra', modelId: 'anthropic/claude-sonnet-5-5' } as MastraLanguageModel,
    });

    expect(markedIndexes(out)).toEqual([1, 4]);
  });

  it('leaves prompts for other providers unchanged', async () => {
    const out = await run(new AnthropicCacheProcessor(), plainPrompt(), {
      apiProviderId: 'openai.responses',
      model: openaiModel,
    });

    expect(out).toBeUndefined();
  });

  describe('TTL order (Anthropic rejects a 1h mark after a 5m mark)', () => {
    /** TTLs of the prompt's marks in wire order; a mark without a TTL is Anthropic's default 5m. */
    const promptTtls = (prompt: LanguageModelV2Prompt | undefined) =>
      (prompt ?? []).flatMap(message => {
        const ttl = (options: any) => {
          const mark = options?.anthropic?.cacheControl;
          return mark ? [mark.ttl ?? '5m'] : [];
        };
        if (typeof message.content === 'string') return ttl(message.providerOptions);
        const parts = message.content as { providerOptions?: unknown }[];
        return parts.flatMap((part, i) => {
          const own = ttl(part.providerOptions);
          return own.length || i < parts.length - 1 ? own : ttl(message.providerOptions);
        });
      });

    const inputStep = async (
      processor: AnthropicCacheProcessor,
      tools: Record<string, unknown>,
      providerOptions: Record<string, unknown>,
    ) => {
      const state: Record<string, unknown> = {};
      await processor.processInputStep({ tools, providerOptions, state } as never);
      return state;
    };

    it("writes 5m marks after a caller's 5m mark instead of 1h", async () => {
      const prompt = plainPrompt();
      prompt[0] = { ...prompt[0]!, providerOptions: fiveMinutes } as LanguageModelV2Prompt[number];

      const out = await run(new AnthropicCacheProcessor(), prompt);

      expect(markedIndexes(out)).toEqual([0, 1, 4]);
      expect(promptTtls(out)).toEqual(['5m', '5m', '5m']);
    });

    it('treats a caller mark without a TTL as 5m', async () => {
      const prompt = plainPrompt();
      prompt[0] = {
        ...prompt[0]!,
        providerOptions: { anthropic: { cacheControl: { type: 'ephemeral' } } },
      } as LanguageModelV2Prompt[number];

      const out = await run(new AnthropicCacheProcessor(), prompt);

      expect(promptTtls(out)).toEqual(['5m', '5m', '5m']);
    });

    it("keeps 1h on marks before the caller's 5m mark and 5m after it", async () => {
      const { prompt, messageList } = memoryRequest('new');
      prompt[3] = { ...prompt[3]!, providerOptions: fiveMinutes } as LanguageModelV2Prompt[number];

      const out = await run(new AnthropicCacheProcessor(), prompt, { messageList });

      // Caller's 3 (5m); the instructions end (1) stays 1h; memory end (5) and latest (8) drop to 5m; chunk 4 is a fifth.
      expect(markedIndexes(out)).toEqual([1, 3, 5, 8]);
      expect(promptTtls(out)).toEqual(['1h', '5m', '5m', '5m']);
    });

    it('writes 5m marks after a 5m tool mark', async () => {
      const processor = new AnthropicCacheProcessor();
      const state = await inputStep(processor, { search: { providerOptions: fiveMinutes } }, {});

      const out = await run(processor, plainPrompt(), { state });

      expect(promptTtls(out)).toEqual(['5m', '5m']);
    });

    it('keeps 1h marks before 5m request-level caching and leaves the last block to it', async () => {
      const processor = new AnthropicCacheProcessor();
      const state = await inputStep(processor, {}, { anthropic: { cacheControl: { type: 'ephemeral' } } });

      const out = await run(processor, plainPrompt(), { state });

      // Request-level caching marks the last block itself; a 1h mark there is a TTL conflict Anthropic rejects.
      expect(markedIndexes(out)).toEqual([1]);
      expect(promptTtls(out)).toEqual(['1h']);
    });

    it('leaves the last block to request-level caching with the same TTL too', async () => {
      const processor = new AnthropicCacheProcessor();
      const state = await inputStep(processor, {}, { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } });

      const out = await run(processor, plainPrompt(), { state });

      expect(markedIndexes(out)).toEqual([1]);
    });

    it('leaves out 5m marks that would come before 1h request-level caching', async () => {
      const processor = new AnthropicCacheProcessor({ ttl: '5m' });
      const state = await inputStep(processor, {}, { anthropic: { cacheControl: { type: 'ephemeral', ttl: '1h' } } });

      const out = await run(processor, plainPrompt(), { state });

      expect(markedIndexes(out)).toEqual([]);
    });

    it("leaves out 5m marks that would come before a caller's 1h mark", async () => {
      const prompt = plainPrompt();
      const latest = prompt[4]!.content as any[];
      latest[0] = { ...latest[0], providerOptions: oneHour };

      const out = await run(new AnthropicCacheProcessor({ ttl: '5m' }), prompt);

      // The system marks would precede the 1h part; the last part of the latest message comes after it.
      expect(markedIndexes(out)).toEqual([4]);
      expect(promptTtls(out)).toEqual(['1h', '5m']);
    });
  });

  it('rejects a TTL Anthropic does not accept', () => {
    expect(() => new AnthropicCacheProcessor({ ttl: '10m' as never })).toThrow(/ttl/);
  });
});
