import type { ProcessLLMRequestArgs } from '@mastra/core/processors';

type Prompt = ProcessLLMRequestArgs['prompt'];

/**
 * Hints where the stable part of memory's context ends: the last observation chunk.
 *
 * Memory renders each observation chunk as its own closed `<observations>` block, newest last, and puts what
 * changes more often (date hints, the current task, the suggested response) after them. An update that only adds
 * chunks leaves every earlier message unchanged, so a prompt cache that ends on the last chunk stays valid.
 *
 * The hint is `providerOptions.mastra.cacheBoundary: true`, set on the prompt of one model call only, so it is never
 * stored. Provider adapters never forward `providerOptions.mastra`; a model adapter that supports prompt caching can
 * turn it into a real cache mark within its own limits.
 *
 * Chat Completions endpoints (`*.chat`) get no hint: core merges their leading system messages into one and skips the
 * merge when an earlier message carries `providerOptions`. Only a chunk memory rendered itself is hinted: `rendered` is the
 * text of the system messages memory tagged in the message list this step, so an instruction that only looks like a
 * chunk is never hinted. Returns `undefined` when nothing is hinted.
 */
export function markObservationCacheBoundary(
  prompt: Prompt,
  apiProviderId: string | undefined,
  rendered: readonly unknown[] | undefined,
): Prompt | undefined {
  if (!apiProviderId || apiProviderId.endsWith('.chat')) return undefined;
  const chunks = new Set(
    rendered?.filter((content): content is string => typeof content === 'string' && isObservationChunk(content)),
  );
  if (chunks.size === 0) return undefined;
  let boundary = -1;
  prompt.forEach((message, index) => {
    if (message.role === 'system' && chunks.has(message.content)) boundary = index;
  });
  if (boundary < 0) return undefined;
  return prompt.map((message, index) =>
    index === boundary
      ? {
          ...message,
          providerOptions: {
            ...message.providerOptions,
            mastra: { ...message.providerOptions?.mastra, cacheBoundary: true },
          },
        }
      : message,
  ) as Prompt;
}

const isObservationChunk = (content: string) =>
  content.startsWith('<observations>\n') && content.endsWith('\n</observations>');
