import type { Plugin } from '@opencode/plugin';

// What the Observer and Reflector model path assumes about OpenCode. Each export names the
// OpenCode source it was read from (OpenCode at commit 3d9e6d9b8b, @opencode/plugin 2.5.1). The
// client's generated types are not exported, so the types come from the plugin context.

/** A model reference as sessions and agents store it: `id` is `Model.Info.id`, not `modelID`. */
export type HostModelRef = NonNullable<Awaited<ReturnType<Plugin.Context['agent']['get']>>['data']['model']>;

/** A model of `ctx.model.list()`. */
export type HostModelInfo = Awaited<ReturnType<Plugin.Context['model']['list']>>['data'][number];

/**
 * What `ctx.session.generate` resolves with. It resolves once, after the model finished, with the
 * whole reply text: the host buffers the call (packages/core/src/session/generate.ts:126-150,
 * `llm.generate` then `Message.text(response.message)`). Nothing streams in between.
 */
export type HostGenerateResult = Awaited<ReturnType<Plugin.Context['session']['generate']>>;

/** Token counts `ctx.session.generate` returns. */
export type HostTokens = HostGenerateResult['tokens'];

// ---------------------------------------------------------------------------------------------
// Agents

/**
 * Shapes a hidden agent the way OpenCode shapes its built-in `title` agent: primary mode, hidden,
 * every permission denied (packages/core/src/plugin/agent.ts:102-108).
 *
 * The plugin cannot copy the user's `title` model here: config `agents.<id>` entries, including
 * `model`, `request` and `variant`, are applied by OpenCode's config agent plugin, which runs after
 * every user plugin (packages/core/src/config/plugin/agent.ts:63-105,
 * packages/core/src/plugin/internal.ts:266-269). So models are resolved at call time instead.
 */
export function shapeHiddenAgent(
  agent: { name: unknown; description?: string; mode: string; hidden: boolean; permissions: unknown[] },
  name: string,
  description: string,
): void {
  agent.name = name;
  agent.description = description;
  agent.mode = 'primary';
  agent.hidden = true;
  agent.permissions.push({ action: '*', resource: '*', effect: 'deny' });
}

/**
 * The model configured on an agent, or undefined when the agent has none. `ctx.agent.get`
 * rejects for an unknown agent (packages/core/src/agent.ts `get`, surfaced through
 * packages/plugin/src/promise/adapter.ts), which counts as no model here.
 */
export async function agentModel(ctx: Plugin.Context, agentID: string): Promise<HostModelRef | undefined> {
  try {
    return (await ctx.agent.get({ agentID })).data.model;
  } catch {
    return undefined;
  }
}

// ---------------------------------------------------------------------------------------------
// Sessions

/**
 * The parent of a session, or undefined when the session is gone. `ctx.session.get` rejects for
 * a missing session (packages/core/src/session/context.ts `select` dies with "Session not found";
 * the session route fails the same way). Any other rejection is also read as gone: the caller then
 * creates a new helper, which costs one empty session.
 */
export async function sessionParent(
  ctx: Plugin.Context,
  sessionID: string,
): Promise<{ parentID: string | undefined } | undefined> {
  try {
    const info = await ctx.session.get({ sessionID });
    return { parentID: info.parentID };
  } catch {
    return undefined;
  }
}

// Deleting a session also deletes its child sessions, so helper sessions go with the observed
// session and the plugin only removes its own storage keys (packages/core/src/session.ts:425-439).

// ---------------------------------------------------------------------------------------------
// Models

/**
 * Families OpenCode tries, in order, when it picks the small model of a provider for titles.
 * `Model.small` is not on the plugin context, so the plugin repeats the rule
 * (packages/core/src/model.ts:377-389).
 */
export const SMALL_MODEL_FAMILIES = ['gpt-luna', 'gemini-flash-lite', 'gemini-flash', 'claude-haiku'] as const;

/**
 * Whether OpenCode would offer `model` as a provider's small model: enabled, active, text in and
 * text out (packages/core/src/model.ts:377-389).
 */
export function isSmallModelCandidate(model: HostModelInfo): boolean {
  return (
    model.enabled !== false &&
    model.status === 'active' &&
    model.capabilities.input.some(item => item.startsWith('text')) &&
    model.capabilities.output.some(item => item.startsWith('text'))
  );
}

/** The small model OpenCode would choose for titles on `providerID`. */
export function smallModel(models: readonly HostModelInfo[], providerID: string): HostModelInfo | undefined {
  const candidates = models.filter(model => model.providerID === providerID && isSmallModelCandidate(model));
  for (const family of SMALL_MODEL_FAMILIES) {
    const match = candidates.find(model => model.family === family);
    if (match !== undefined) return match;
  }
  return undefined;
}

/**
 * The entry of `models` that `ref` names. OpenCode matches a reference on `providerID` and `id`
 * and selects only enabled models (packages/core/src/session/runner/model.ts:94-101,
 * packages/core/src/model.ts:303).
 */
export function findModel(models: readonly HostModelInfo[], ref: HostModelRef): HostModelInfo | undefined {
  return models.find(model => model.providerID === ref.providerID && model.id === ref.id && model.enabled !== false);
}

/** Variants that reduce reasoning, in OpenCode's preference order (packages/core/src/session/context.ts:299). */
const MINIMAL_REASONING_VARIANTS = ['none', 'minimal', 'low'] as const;

/**
 * The variant OpenCode gives its title model when the configured or small model names none: the
 * first minimal reasoning variant the model has (packages/core/src/session/context.ts:147-153,301-302).
 */
export function minimalVariant(model: HostModelInfo): string | undefined {
  return MINIMAL_REASONING_VARIANTS.find(id => model.variants.some(item => item.id === id));
}

/**
 * The variant OpenCode uses when its title falls back to the session's own model: a minimal
 * reasoning variant, where `low` counts only when it ranks below the session's selected variant,
 * because `low` can turn reasoning on for a model whose default does not reason. Undefined means
 * the session's own variant stays (packages/core/src/session/context.ts:154-157,304-311).
 */
export function lowerVariant(model: HostModelInfo, selected: string | undefined): string | undefined {
  /** Position of a variant in the model's variant list; -1 when the model has no such variant. */
  const rank = (id: string | undefined) => model.variants.findIndex(item => item.id === id);
  return MINIMAL_REASONING_VARIANTS.find(id => rank(id) !== -1 && (id !== 'low' || rank(id) < rank(selected)));
}

// ---------------------------------------------------------------------------------------------
// Requests

/**
 * The prompt `ctx.session.generate` sends arrives as the last user message of the `generate`
 * hook request, as one text part (packages/core/src/session/generate.ts:86-119 builds it with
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
 * Generation settings the `generate` hook may set on `options` (packages/ai/src/schema/options.ts:218-228).
 * Any other key is sent as a native provider option: a raw request body key of the provider
 * (packages/core/src/session/model-request.ts:496-499). An agent's `request.body` and
 * `request.headers` from config are applied to every request of that agent by OpenCode itself
 * (packages/core/src/config/plugin/agent.ts:90-93), so the plugin does not pass provider options.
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
 * cache reads and writes, and `output` leaves out reasoning (packages/core/src/session/usage.ts:11-19);
 * the AI SDK counts both inside the totals.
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
 * The HTTP status of a failed host call, searched through `cause` and `error` wrappers. In
 * process, `ctx.session.generate` rejects with the provider's `AIError`, which exposes `status`
 * (packages/ai/src/schema/errors.ts:261-274); other errors may carry `statusCode` or a
 * `response.status`.
 *
 * `generate` has already retried a retryable failure by the time it rejects: up to 10 attempts
 * with backoff and `retry-after`, and up to an hour while the provider's host is unreachable
 * (packages/core/src/model-retry.ts:20-36,37-61,92-102, applied in packages/core/src/session/generate.ts:126).
 */
export function failureStatus(error: unknown): number | undefined {
  const seen = new Set<object>();
  const queue: unknown[] = [error];
  while (queue.length > 0) {
    const current = queue.shift();
    if (typeof current !== 'object' || current === null || seen.has(current)) continue;
    seen.add(current);
    const record = current as Record<string, unknown>;
    const status = httpStatus(record.status) ?? httpStatus(record.statusCode) ?? responseStatus(record.response);
    if (status !== undefined) return status;
    queue.push(record.cause, record.error);
  }
  return undefined;
}

/** `value` when it is an HTTP status code. */
function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** The status of a fetch-style `response` object. */
function responseStatus(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null ? httpStatus((value as { status?: unknown }).status) : undefined;
}
