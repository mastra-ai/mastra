import type { ProcessLLMRequestArgs } from '@mastra/core/processors';

type Prompt = ProcessLLMRequestArgs['prompt'];

/**
 * Hints where the stable parts of the prompt end around memory's context, for a prompt cache.
 *
 * Memory renders each observation chunk as its own closed `<observations>` block, newest last, and puts what
 * changes more often (date hints, the current task, the suggested response) after them. Two hints follow from that,
 * each `providerOptions.mastra.cacheBoundary: true` with a `boundaryName`:
 * - `'before-observations'` on the system message just before memory's context (the end of the agent's instructions),
 *   so a cache that ends there stays valid when memory rewrites its observations.
 * - `'after-observations'` on the last observation chunk, so a cache that ends there stays valid when an update only
 *   adds chunks.
 *
 * Memory before `boundaryName` set `cacheBoundary: true` on the last chunk only, so a hint without a name means
 * `'after-observations'`. A reader that knows only `cacheBoundary: true` and looks for it after memory's context
 * still finds the last chunk alone.
 *
 * The hints are set on the prompt of one model call only, so they are never stored. Provider adapters never forward
 * `providerOptions.mastra`; a model adapter that supports prompt caching can turn them into real cache marks within
 * its own limits.
 *
 * Chat Completions endpoints (`*.chat`) get no hint: core merges their leading system messages into one and skips the
 * merge when an earlier message carries `providerOptions`. Only messages memory rendered itself count: `rendered` is the
 * text of the system messages memory tagged in the message list this step, so an instruction that only looks like a
 * chunk is never hinted. Hints nothing on a prompt without an observation chunk. Returns `undefined` when nothing is
 * hinted.
 */
export function markObservationCacheBoundary(
  prompt: Prompt,
  apiProviderId: string | undefined,
  rendered: readonly unknown[] | undefined,
): Prompt | undefined {
  if (!apiProviderId || apiProviderId.endsWith('.chat')) return undefined;
  const memory = new Set(rendered?.filter((content): content is string => typeof content === 'string'));
  const boundary = prompt.findLastIndex(m => isMemory(m, memory) && isObservationChunk(m.content as string));
  if (boundary < 0) return undefined;
  const memoryStart = prompt.findIndex(m => isMemory(m, memory));
  const beforeMemory = memoryStart > 0 && prompt[memoryStart - 1]!.role === 'system' ? memoryStart - 1 : -1;

  return prompt.map((message, index) =>
    index === boundary
      ? withCacheBoundary(message, 'after-observations')
      : index === beforeMemory
        ? withCacheBoundary(message, 'before-observations')
        : message,
  ) as Prompt;
}

const isMemory = (message: Prompt[number], memory: ReadonlySet<string>) =>
  message.role === 'system' && memory.has(message.content);

const withCacheBoundary = (message: Prompt[number], boundaryName: 'before-observations' | 'after-observations') =>
  ({
    ...message,
    providerOptions: {
      ...message.providerOptions,
      mastra: { ...message.providerOptions?.mastra, cacheBoundary: true, boundaryName },
    },
  }) as Prompt[number];

const isObservationChunk = (content: string) =>
  content.startsWith('<observations>\n') && content.endsWith('\n</observations>');
