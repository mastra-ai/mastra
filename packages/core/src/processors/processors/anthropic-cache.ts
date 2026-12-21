import type { LanguageModelV2Prompt } from '@ai-sdk/provider-v5';
import type { ProcessLLMRequestArgs, ProcessLLMRequestResult, Processor } from '../index';

/** How long Anthropic keeps a cached prefix after its last use. A `1h` write costs twice a `5m` one. */
export type AnthropicCacheTTL = '5m' | '1h';

/** What to mark: the whole prompt so far, or only system messages (for one-shot calls whose messages never come back). */
export type AnthropicCacheScope = 'conversation' | 'system';

export interface AnthropicCacheProcessorOptions {
  /** TTL of every cache mark this processor writes. Defaults to `1h`. */
  ttl?: AnthropicCacheTTL;
  /**
   * `'conversation'` (default) also marks the latest message, so the next step reads the conversation back.
   * `'system'` marks system messages only: a one-shot call never sends its latest message again, so a mark on it
   * would be a cache write nobody reads.
   */
  scope?: AnthropicCacheScope;
}

type PromptMessage = LanguageModelV2Prompt[number];

/** Anthropic accepts at most four cache marks per request and the adapter drops every mark after the fourth. */
const MAX_ANTHROPIC_CACHE_MARKS = 4;

const OBSERVATIONAL_MEMORY_TAG = 'observational-memory';

const cacheControlOf = (providerOptions: unknown) => {
  const anthropic = (providerOptions as { anthropic?: Record<string, unknown> } | undefined)?.anthropic;
  return (anthropic?.cacheControl ?? anthropic?.cache_control) as { ttl?: unknown } | undefined;
};

const hasCacheMark = (providerOptions: unknown) => Boolean(cacheControlOf(providerOptions));

/** A mark's TTL; Anthropic defaults a mark without one to `5m`. */
const ttlOf = (providerOptions: unknown): AnthropicCacheTTL =>
  cacheControlOf(providerOptions)?.ttl === '1h' ? '1h' : '5m';

/**
 * A mark's place in the request Anthropic receives: tools first, then the prompt by message and part, then
 * request-level caching, which Anthropic applies to the last block.
 */
type CacheMark = { message: number; part: number; ttl: AnthropicCacheTTL };

const isBefore = (a: CacheMark, b: CacheMark) => a.message < b.message || (a.message === b.message && a.part < b.part);

// Finds marks the way the Anthropic adapter does: a part's own mark, else the message's mark on its last part.
const promptMarks = (prompt: LanguageModelV2Prompt) =>
  prompt.flatMap((message, index): CacheMark[] => {
    if (typeof message.content === 'string') {
      return hasCacheMark(message.providerOptions)
        ? [{ message: index, part: 0, ttl: ttlOf(message.providerOptions) }]
        : [];
    }
    const parts = message.content as Array<{ providerOptions?: unknown }>;
    return parts.flatMap((part, i): CacheMark[] => {
      const options = hasCacheMark(part.providerOptions)
        ? part.providerOptions
        : i === parts.length - 1 && hasCacheMark(message.providerOptions)
          ? message.providerOptions
          : undefined;
      return options ? [{ message: index, part: i, ttl: ttlOf(options) }] : [];
    });
  });

/**
 * Which boundary memory hinted on this message for this call: `'before-observations'` on the message before its context,
 * `'after-observations'` on its last chunk. Older memory sets `cacheBoundary: true` with no name, on the last chunk only.
 */
const cacheBoundaryHint = (message: PromptMessage) => {
  const mastra = message.providerOptions?.mastra as { cacheBoundary?: unknown; boundaryName?: unknown } | undefined;
  if (mastra?.cacheBoundary !== true) return undefined;
  return mastra.boundaryName === 'before-observations' ? 'before-observations' : 'after-observations';
};

const isSystem = (message: PromptMessage): message is PromptMessage & { role: 'system' } => message.role === 'system';

const isObservationChunk = (content: string) =>
  content.startsWith('<observations>\n') && content.endsWith('\n</observations>');

/**
 * Indexes of the messages to mark, most valuable first (-1 when there is none): the last system message, the latest
 * message, the message before memory's context and memory's last observation chunk. Chat Completions routes merge the
 * leading system messages into one, so they get only the first two.
 */
const cacheMarkCandidates = (prompt: LanguageModelV2Prompt, chatRoute: boolean, memory: ReadonlySet<unknown>) => {
  const candidates = [prompt.findLastIndex(isSystem), prompt.length - 1];
  if (chatRoute) return candidates;
  const hintedBefore = prompt.findIndex(m => isSystem(m) && cacheBoundaryHint(m) === 'before-observations');
  const hintedAfter = prompt.findLastIndex(m => isSystem(m) && cacheBoundaryHint(m) === 'after-observations');
  // Memory without hints: its context starts at the first message it tagged, and its last chunk is found by text.
  const before = hintedBefore >= 0 ? hintedBefore : prompt.findIndex(m => isSystem(m) && memory.has(m.content)) - 1;
  const after =
    hintedAfter >= 0
      ? hintedAfter
      : prompt.findLastIndex(m => isSystem(m) && memory.has(m.content) && isObservationChunk(m.content));
  return [...candidates, prompt[before]?.role === 'system' ? before : -1, after];
};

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
 * Anthropic rejects a `1h` mark that comes after a `5m` one (tools, then system, then messages, then request-level
 * caching; a mark without a TTL is `5m`). So a mark after an existing `5m` mark is written as `5m`, and a `5m` mark that
 * would come before an existing `1h` mark is left out.
 *
 * Request-level caching (`providerOptions.anthropic.cacheControl`) marks the last block itself, and Anthropic rejects a
 * different TTL there, so with it on the latest message is left to it.
 *
 * Only requests to Anthropic models are changed. On Chat Completions routes (`*.chat`) core merges the leading system
 * messages into one, so only the last system message and the latest message are marked there. A mark already on a
 * message is kept as it is.
 *
 * With `scope: 'system'` only the system messages in that list are marked. Use it for one-shot calls, such as a
 * memory observer, where the next request never starts with this one's latest message.
 *
 * Add it last among the agent's input processors, so it sees the prompt the other processors built.
 *
 * @example
 * ```ts
 * const agent = new Agent({
 *   name: 'Support agent',
 *   model: 'anthropic/claude-sonnet-5-5',
 *   inputProcessors: [new AnthropicCacheProcessor({ ttl: '1h' })],
 * });
 * ```
 */
export class AnthropicCacheProcessor implements Processor<'anthropic-cache'> {
  readonly id = 'anthropic-cache' as const;
  readonly name = 'Anthropic Cache';
  readonly #ttl: AnthropicCacheTTL;
  readonly #scope: AnthropicCacheScope;

  constructor({ ttl = '1h', scope = 'conversation' }: AnthropicCacheProcessorOptions = {}) {
    if (ttl !== '5m' && ttl !== '1h') {
      throw new Error(`AnthropicCacheProcessor: ttl must be '5m' or '1h', got ${JSON.stringify(ttl)}`);
    }
    if (scope !== 'conversation' && scope !== 'system') {
      throw new Error(
        `AnthropicCacheProcessor: scope must be 'conversation' or 'system', got ${JSON.stringify(scope)}`,
      );
    }
    this.#ttl = ttl;
    this.#scope = scope;
  }

  processLLMRequest({
    prompt,
    model,
    apiProviderId,
    messageList,
    tools,
    activeTools,
    providerOptions,
  }: ProcessLLMRequestArgs): ProcessLLMRequestResult {
    if (!isAnthropicRoute(apiProviderId, model)) return undefined;

    const out = [...prompt];
    const chatRoute = Boolean((apiProviderId ?? model?.provider)?.endsWith('.chat'));
    const memory = new Set(messageList?.getSystemMessages(OBSERVATIONAL_MEMORY_TAG).map(message => message.content));
    // These are the call's final settings, after prepareStep. Only tools the call sends carry marks to Anthropic.
    const toolMarks = Object.entries(tools ?? {})
      .filter(([name]) => !activeTools || activeTools.includes(name))
      .map(([, tool]) => (tool as { providerOptions?: unknown } | undefined)?.providerOptions)
      .filter(hasCacheMark)
      .map((options): CacheMark => ({ message: -1, part: 0, ttl: ttlOf(options) }));
    // Request-level caching marks the last block itself, and Anthropic rejects a mark there with a different TTL.
    const automaticCaching = hasCacheMark(providerOptions);
    const requestMark: CacheMark[] = automaticCaching
      ? [{ message: Number.MAX_SAFE_INTEGER, part: 0, ttl: ttlOf(providerOptions) }]
      : [];
    const marks = [...toolMarks, ...requestMark, ...promptMarks(out)];
    for (const index of new Set(cacheMarkCandidates(out, chatRoute, memory))) {
      if (index < 0 || marks.length >= MAX_ANTHROPIC_CACHE_MARKS) continue;
      if (automaticCaching && index === out.length - 1) continue;
      if (this.#scope === 'system' && out[index]!.role !== 'system') continue;
      const message = out[index]!;
      const part = typeof message.content === 'string' ? 0 : message.content.length - 1;
      // A mark already there is kept as it is.
      if (part < 0 || marks.some(mark => mark.message === index && mark.part === part)) continue;
      // Anthropic rejects a 1h mark after a 5m one: after a 5m mark write 5m, and leave out a 5m mark before a 1h one.
      const at: CacheMark = { message: index, part, ttl: this.#ttl };
      if (marks.some(mark => mark.ttl === '5m' && isBefore(mark, at))) at.ttl = '5m';
      if (at.ttl === '5m' && marks.some(mark => mark.ttl === '1h' && isBefore(at, mark))) continue;
      out[index] = this.#mark(message, at.ttl);
      marks.push(at);
    }
    return { prompt: out };
  }

  /** Adds a cache mark to a message, on its last part when it has parts. */
  #mark(message: PromptMessage, ttl: AnthropicCacheTTL): PromptMessage {
    const withMark = <T extends { providerOptions?: PromptMessage['providerOptions'] }>(target: T): T => ({
      ...target,
      providerOptions: {
        ...target.providerOptions,
        anthropic: { ...target.providerOptions?.anthropic, cacheControl: { type: 'ephemeral', ttl } },
      },
    });

    if (typeof message.content === 'string') return withMark(message);
    const content = [...message.content];
    content[content.length - 1] = withMark(content[content.length - 1]!);
    return { ...message, content } as PromptMessage;
  }
}
