import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import type { ProcessInputStepArgs, ProcessLLMRequestArgs, ProcessLLMRequestResult, Processor } from '../index';

/** How long Anthropic keeps a cached prefix after its last use. A `1h` write costs twice a `5m` one. */
export type AnthropicCacheTTL = '5m' | '1h';

export interface AnthropicCacheProcessorOptions {
  /** TTL of every cache mark this processor writes. Defaults to `1h`. */
  ttl?: AnthropicCacheTTL;
}

type PromptMessage = LanguageModelV2Prompt[number];

/** Anthropic accepts at most four cache marks per request and the adapter drops every mark after the fourth. */
const MAX_ANTHROPIC_CACHE_MARKS = 4;

/** Marks this step's request carries outside the prompt (tool marks, request-level caching), counted on the input step. */
const STATE_OTHER_MARKS_KEY = '__mastra_anthropic_cache_other_marks__';

const OBSERVATIONAL_MEMORY_TAG = 'observational-memory';

const hasCacheMark = (providerOptions: unknown) => {
  const anthropic = (providerOptions as { anthropic?: Record<string, unknown> } | undefined)?.anthropic;
  return Boolean(anthropic?.cacheControl ?? anthropic?.cache_control);
};

// Counts marks the way the Anthropic adapter does: a part's own mark, else the message's mark on its last part.
const countPromptMarks = (prompt: LanguageModelV2Prompt) => {
  let count = 0;
  for (const message of prompt) {
    if (typeof message.content === 'string') {
      if (hasCacheMark(message.providerOptions)) count++;
      continue;
    }
    const parts = message.content as Array<{ providerOptions?: unknown }>;
    count += parts.filter(part => hasCacheMark(part.providerOptions)).length;
    const lastPart = parts.at(-1);
    if (lastPart && !hasCacheMark(lastPart.providerOptions) && hasCacheMark(message.providerOptions)) count++;
  }
  return count;
};

/**
 * Which boundary memory hinted on this message for this call: `'before-observations'` on the message before its context,
 * `'after-observations'` on its last chunk. Older memory sets `cacheBoundary: true` with no name, on the last chunk only.
 */
const cacheBoundaryHint = (message: PromptMessage) => {
  const mastra = message.providerOptions?.mastra as { cacheBoundary?: unknown; boundaryName?: unknown } | undefined;
  if (mastra?.cacheBoundary !== true) return undefined;
  return mastra.boundaryName === 'before-observations' ? 'before-observations' : 'after-observations';
};

const isObservationChunk = (content: string) =>
  content.startsWith('<observations>\n') && content.endsWith('\n</observations>');

const isAnthropicRoute = (apiProviderId: string | undefined, model: ProcessLLMRequestArgs['model']) => {
  const provider = typeof model?.provider === 'string' ? model.provider : undefined;
  const modelId = typeof model?.modelId === 'string' ? model.modelId : undefined;
  // `anthropic.messages`, `vertex.anthropic.messages`, or an Anthropic model behind a gateway (`anthropic/claude-...`).
  return (
    [apiProviderId, provider].some(id => id?.split('.').includes('anthropic')) ||
    Boolean(modelId?.startsWith('anthropic/'))
  );
};

/**
 * Places Anthropic prompt-cache marks so a long-running agent reads its stable prefix back from the cache on each step.
 *
 * Marks, at most four (Anthropic's limit), on this model call's prompt only, so nothing is stored. In this order:
 * 1. The last system message: the end of the instructions and memory's context.
 * 2. The latest message: the conversation so far.
 * 3. The system message just before observational memory's context, so the instructions stay cached when memory
 *    rewrites its observations. Memory hints it with `boundaryName: 'before-observations'`; without
 *    the hint, memory's context is found by the system messages it tagged `observational-memory` in the message list.
 * 4. The last observation chunk of memory's context (the one memory hints with `boundaryName: 'after-observations'`,
 *    else the last chunk by its text), so an update that only adds chunks still reads the older ones back.
 *
 * Memory's hints are `providerOptions.mastra.cacheBoundary: true` with a `boundaryName`. A hint without a name comes
 * from an older memory and means `'after-observations'`.
 *
 * Marks the tools carry, request-level caching (`providerOptions.anthropic.cacheControl`) and marks already on the
 * prompt count toward the four. A mark that would make a fifth is left out, from the end of the list first.
 *
 * Only requests to Anthropic models are changed. On Chat Completions routes (`*.chat`) core merges the leading system
 * messages into one, so only the last system message and the latest message are marked there. A mark already on a
 * message is kept as it is.
 *
 * Add it last among the agent's input processors, so it sees the prompt the other processors built.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   model: 'anthropic/claude-sonnet-4-5',
 *   inputProcessors: [new AnthropicCacheProcessor({ ttl: '1h' })],
 * });
 * ```
 */
export class AnthropicCacheProcessor implements Processor<'anthropic-cache'> {
  readonly id = 'anthropic-cache' as const;
  readonly name = 'Anthropic Cache';
  readonly #cacheControl: { type: 'ephemeral'; ttl: AnthropicCacheTTL };

  constructor({ ttl = '1h' }: AnthropicCacheProcessorOptions = {}) {
    if (ttl !== '5m' && ttl !== '1h') {
      throw new Error(`AnthropicCacheProcessor: ttl must be '5m' or '1h', got ${JSON.stringify(ttl)}`);
    }
    this.#cacheControl = { type: 'ephemeral', ttl };
  }

  processInputStep({ tools, providerOptions, state }: ProcessInputStepArgs) {
    const toolMarks = Object.values(tools ?? {}).filter(tool =>
      hasCacheMark((tool as { providerOptions?: unknown } | undefined)?.providerOptions),
    ).length;
    if (state) state[STATE_OTHER_MARKS_KEY] = toolMarks + (hasCacheMark(providerOptions) ? 1 : 0);
  }

  processLLMRequest({
    prompt,
    model,
    apiProviderId,
    messageList,
    state,
  }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    if (!isAnthropicRoute(apiProviderId, model)) return undefined;

    const out = [...prompt];
    // Marks left for this processor once the tools', request-level and already-present marks are counted.
    const otherMarks = typeof state?.[STATE_OTHER_MARKS_KEY] === 'number' ? state[STATE_OTHER_MARKS_KEY] : 0;
    let budget = MAX_ANTHROPIC_CACHE_MARKS - otherMarks - countPromptMarks(out);
    // Marks in order of value; a mark that would pass the limit is left out, and keeping one already there is free.
    const markAt = (index: number) => {
      const marked = this.#mark(out[index]!);
      const added = countPromptMarks([marked]) - countPromptMarks([out[index]!]);
      if (added > budget) return;
      out[index] = marked;
      budget -= added;
    };

    const lastIndex = out.length - 1;
    const lastSystemIndex = out.findLastIndex(message => message.role === 'system');
    if (lastSystemIndex >= 0) markAt(lastSystemIndex);
    if (lastIndex >= 0 && lastIndex !== lastSystemIndex) markAt(lastIndex);

    const chatRoute = (apiProviderId ?? model?.provider)?.endsWith('.chat');
    if (chatRoute) return { prompt: out };

    const memory = new Set(
      (messageList?.getSystemMessages(OBSERVATIONAL_MEMORY_TAG) ?? [])
        .map(message => message.content)
        .filter((content): content is string => typeof content === 'string'),
    );
    const hintedBeforeMemory = out.findIndex(
      message => message.role === 'system' && cacheBoundaryHint(message) === 'before-observations',
    );
    // Without memory's tags, everything after its 'before-observations' hint up to the last system message is its context.
    const isMemory = (message: PromptMessage, index: number) =>
      message.role === 'system' &&
      (memory.size > 0 ? memory.has(message.content) : hintedBeforeMemory >= 0 && index > hintedBeforeMemory);
    const memoryStart = hintedBeforeMemory >= 0 ? hintedBeforeMemory + 1 : out.findIndex(isMemory);
    if (memoryStart < 0 || memoryStart > lastSystemIndex) return { prompt: out };

    const beforeMemory = memoryStart - 1;
    if (beforeMemory >= 0 && beforeMemory !== lastSystemIndex && out[beforeMemory]!.role === 'system') {
      markAt(beforeMemory);
    }

    const chunks = out
      .map((message, index) => ({ message, index }))
      .filter(({ message, index }) => index > memoryStart && index <= lastSystemIndex && isMemory(message, index));
    const hinted = chunks.findLast(({ message }) => cacheBoundaryHint(message) === 'after-observations');
    const boundary =
      hinted ??
      chunks.findLast(({ message }) => typeof message.content === 'string' && isObservationChunk(message.content));
    if (boundary) markAt(boundary.index);

    return { prompt: out };
  }

  /** Adds this processor's cache mark to a message, on its last part when it has parts. Keeps a mark already there. */
  #mark(message: PromptMessage): PromptMessage {
    const withMark = <T extends { providerOptions?: PromptMessage['providerOptions'] }>(target: T): T =>
      hasCacheMark(target.providerOptions)
        ? target
        : {
            ...target,
            providerOptions: {
              ...target.providerOptions,
              anthropic: { ...target.providerOptions?.anthropic, cacheControl: { ...this.#cacheControl } },
            },
          };

    if (typeof message.content === 'string') return withMark(message);
    if (message.content.length === 0 || hasCacheMark(message.providerOptions)) return message;
    const content = [...message.content];
    content[content.length - 1] = withMark(content[content.length - 1]!);
    return { ...message, content } as PromptMessage;
  }
}
