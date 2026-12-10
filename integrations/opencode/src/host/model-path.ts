import type { Plugin } from '@opencode/plugin';

// What the Observer and Reflector model path assumes about OpenCode. Each export names the
// OpenCode source it was read from (D:/dev/opencode-om-ref, `@opencode/plugin` 2.5.1). The
// client's generated types are not exported, so the types come from the plugin context.

/** A model reference as sessions and agents store it: `id` is `Model.Info.id`, not `modelID`. */
export type HostModelRef = NonNullable<Awaited<ReturnType<Plugin.Context['agent']['get']>>['data']['model']>;

/** A model of `ctx.model.list()`. */
export type HostModelInfo = Awaited<ReturnType<Plugin.Context['model']['list']>>['data'][number];

/** Token counts `ctx.session.generate` returns. */
export type HostTokens = Awaited<ReturnType<Plugin.Context['session']['generate']>>['tokens'];

/**
 * Families OpenCode tries, in order, when it picks the small model of a provider for titles.
 * `Model.small` is not on the plugin context, so the plugin repeats the rule
 * (packages/core/src/model.ts, `small`).
 */
export const SMALL_MODEL_FAMILIES = ['gpt-luna', 'gemini-flash-lite', 'gemini-flash', 'claude-haiku'] as const;

/**
 * Whether OpenCode would offer `model` as a provider's small model: active, text in and text out
 * (packages/core/src/model.ts, `small`).
 */
export function isSmallModelCandidate(model: HostModelInfo): boolean {
  return (
    model.status === 'active' &&
    model.capabilities.input.some(item => item.startsWith('text')) &&
    model.capabilities.output.some(item => item.startsWith('text'))
  );
}

/**
 * Whether `models` holds `ref`. OpenCode matches a reference on `providerID` and `id` and
 * selects only enabled models (packages/core/src/session/runner/model.ts, `select`;
 * packages/core/src/model.ts, `available`).
 */
export function listContains(models: readonly HostModelInfo[], ref: HostModelRef): boolean {
  return models.some(model => model.providerID === ref.providerID && model.id === ref.id && model.enabled !== false);
}

/**
 * Permissions of the hidden agents. The built-in `title` agent denies everything the same way
 * (packages/core/src/plugin/agent.ts); config `agents.<id>` entries are applied after plugins
 * and win (packages/core/src/config/plugin/agent.ts).
 */
export const DENY_ALL = { action: '*', resource: '*', effect: 'deny' } as const;

/**
 * The prompt `ctx.session.generate` sends arrives as the last user message of the `generate`
 * hook request, as one text part (packages/core/src/session/generate.ts builds it with
 * `Message.user(input.prompt)`). Another plugin's `generate` hook may run first and add to it, so
 * this returns the text of every text part of that message, joined, or undefined when the last
 * message is not a user message.
 */
export function generatePrompt(
  messages: ReadonlyArray<{ role: string; content: ReadonlyArray<unknown> }>,
): string | undefined {
  const last = messages.at(-1);
  if (last?.role !== 'user') return undefined;
  const texts: string[] = [];
  for (const part of last.content) {
    if (typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' && 'text' in part) {
      if (typeof part.text === 'string') texts.push(part.text);
    }
  }
  return texts.join('\n');
}

/**
 * Generation settings the `generate` hook may set on `options`; any other key is passed to the
 * provider as a native option (packages/ai/src/schema/options.ts, `GenerationOptions`;
 * packages/core/src/session/model-request.ts).
 */
export type HostGenerationOptions = {
  maxTokens?: number;
  temperature?: number;
  topP?: number;
  topK?: number;
  frequencyPenalty?: number;
  presencePenalty?: number;
  seed?: number;
  stop?: string[];
};

/**
 * Converts OpenCode token counts to the AI SDK v2 usage shape. OpenCode's `input` leaves out
 * cache reads and writes, and `output` leaves out reasoning (packages/core/src/session/usage.ts,
 * `tokens`); the AI SDK counts both inside the totals.
 */
export function toV2Usage(tokens: HostTokens): {
  inputTokens: number;
  outputTokens: number;
  totalTokens: number;
  reasoningTokens: number;
  cachedInputTokens: number;
} {
  const inputTokens = tokens.input + tokens.cache.read + tokens.cache.write;
  const outputTokens = tokens.output + tokens.reasoning;
  return {
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
    reasoningTokens: tokens.reasoning,
    cachedInputTokens: tokens.cache.read,
  };
}

/**
 * The HTTP status and retry flag of a failed host call, searched through `cause` and `error`
 * wrappers. In process, `ctx.session.generate` rejects with the provider's `AIError`, which
 * exposes `status` and `isRetryable` (packages/ai/src/schema/errors.ts); other errors may carry
 * `statusCode` or a `response.status`.
 */
export function failureDetails(error: unknown): { status?: number; retryable?: boolean } {
  const seen = new Set<object>();
  let status: number | undefined;
  let retryable: boolean | undefined;
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    status ??= httpStatus(record.status) ?? httpStatus(record.statusCode) ?? responseStatus(record.response);
    if (retryable === undefined && typeof record.isRetryable === 'boolean') retryable = record.isRetryable;
    queue.push(record.cause, record.error);
  }
  return { ...(status === undefined ? {} : { status }), ...(retryable === undefined ? {} : { retryable }) };
}

/** `value` when it is an HTTP status code. */
function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** The status of a fetch-style `response` object. */
function responseStatus(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null ? httpStatus((value as { status?: unknown }).status) : undefined;
}
