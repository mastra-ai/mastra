import type { Plugin } from '@opencode/plugin';

// OpenCode assumptions of the model path (OpenCode at commit 3d9e6d9b8b, @opencode/plugin 2.5.1).
// The client's generated types are not exported, so the types come from the plugin context.

/** `id` is `Model.Info.id`, not `modelID`. */
export type HostModelRef = NonNullable<Awaited<ReturnType<Plugin.Context['agent']['get']>>['data']['model']>;

export type HostModelInfo = Awaited<ReturnType<Plugin.Context['model']['list']>>['data'][number];

/** Resolves once with the whole reply; nothing streams (packages/core/src/session/generate.ts:126-150). */
export type HostGenerateResult = Awaited<ReturnType<Plugin.Context['session']['generate']>>;

export type HostTokens = HostGenerateResult['tokens'];

/**
 * Shapes a hidden agent like OpenCode's `title` agent (packages/core/src/plugin/agent.ts:102-108).
 * Config `agents.<id>` is applied after every plugin, so it overrides this
 * (packages/core/src/config/plugin/agent.ts:63-105); models are therefore resolved at call time.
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

/** `ctx.agent.get` rejects for an unknown agent (packages/core/src/agent.ts `get`); that reads as no model. */
export async function agentModel(ctx: Plugin.Context, agentID: string): Promise<HostModelRef | undefined> {
  try {
    return (await ctx.agent.get({ agentID })).data.model;
  } catch {
    return undefined;
  }
}

/** `ctx.session.get` rejects for a missing session (packages/core/src/session/context.ts `select`); undefined then. */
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

// Deleting a session deletes its child sessions too (packages/core/src/session.ts:425-439).

/** `Model.small` is not on the plugin context, so its family order is repeated (packages/core/src/model.ts:377-389). */
const SMALL_MODEL_FAMILIES = ['gpt-luna', 'gemini-flash-lite', 'gemini-flash', 'claude-haiku'] as const;

function isSmallModelCandidate(model: HostModelInfo): boolean {
  return (
    model.enabled !== false &&
    model.status === 'active' &&
    model.capabilities.input.some(item => item.startsWith('text')) &&
    model.capabilities.output.some(item => item.startsWith('text'))
  );
}

export function smallModel(models: readonly HostModelInfo[], providerID: string): HostModelInfo | undefined {
  const candidates = models.filter(model => model.providerID === providerID && isSmallModelCandidate(model));
  for (const family of SMALL_MODEL_FAMILIES) {
    const match = candidates.find(model => model.family === family);
    if (match !== undefined) return match;
  }
  return undefined;
}

/** OpenCode matches on `providerID` and `id`, enabled models only (packages/core/src/session/runner/model.ts:94-101). */
export function findModel(models: readonly HostModelInfo[], ref: HostModelRef): HostModelInfo | undefined {
  return models.find(model => model.providerID === ref.providerID && model.id === ref.id && model.enabled !== false);
}

// The title model's variant rules (packages/core/src/session/context.ts:147-157,299-311).
const MINIMAL_REASONING_VARIANTS = ['none', 'minimal', 'low'] as const;

export function minimalVariant(model: HostModelInfo): string | undefined {
  return MINIMAL_REASONING_VARIANTS.find(id => model.variants.some(item => item.id === id));
}

/** `low` counts only below the selected variant: it can turn reasoning on. Undefined keeps the session's. */
export function lowerVariant(model: HostModelInfo, selected: string | undefined): string | undefined {
  const rank = (id: string | undefined) => model.variants.findIndex(item => item.id === id);
  return MINIMAL_REASONING_VARIANTS.find(id => rank(id) !== -1 && (id !== 'low' || rank(id) < rank(selected)));
}

/**
 * The `generate` prompt is the last user message (packages/core/src/session/generate.ts:86-119).
 * Another plugin's hook may have added parts, so all its text parts are joined.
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
 * Generation keys of `options` (packages/ai/src/schema/options.ts:218-228); other keys go to the
 * provider body. Config `agents.<id>.request` already applies there (packages/core/src/config/plugin/agent.ts:90-93).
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

/** OpenCode's `input` excludes cache tokens and `output` excludes reasoning (packages/core/src/session/usage.ts:11-19). */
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
 * The HTTP status of a failed `generate`: `AIError.status` (packages/ai/src/schema/errors.ts:261-274),
 * `statusCode` or `response.status`. `generate` has already retried it (packages/core/src/model-retry.ts:20-102).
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

function httpStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

function responseStatus(value: unknown): number | undefined {
  return typeof value === 'object' && value !== null ? httpStatus((value as { status?: unknown }).status) : undefined;
}
