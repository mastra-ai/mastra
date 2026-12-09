/**
 * Usage extraction utilities for converting AI SDK usage to Mastra UsageStats
 */

import type { InputTokenDetails, OutputTokenDetails, UsageStats } from '@mastra/core/observability';
import type { LanguageModelUsage, ProviderMetadata } from '@mastra/core/stream';

/**
 * Provider-specific metadata shapes for type-safe access.
 * These match the actual shapes from AI SDK providers.
 */
interface AnthropicCacheCreation {
  ephemeral_5m_input_tokens?: number;
  ephemeral_1h_input_tokens?: number;
  ephemeral5mInputTokens?: number;
  ephemeral1hInputTokens?: number;
}

interface AnthropicMetadata {
  cacheReadInputTokens?: number;
  cacheCreationInputTokens?: number;
  cacheCreation?: AnthropicCacheCreation;
  /** Raw API usage object; @ai-sdk/anthropic passes the TTL split and the speed through here, not as `cacheCreation`. */
  usage?: { cache_creation?: AnthropicCacheCreation; speed?: string };
}

/**
 * The service tier a call ran in, when it is not the standard one, named like the models.dev modes:
 * Anthropic fast mode (`fast`, from the raw usage) or the OpenAI tier the response names (`fast`, `flex`, …).
 */
export function getServiceTier(providerMetadata?: ProviderMetadata): string | undefined {
  if ((providerMetadata?.anthropic as AnthropicMetadata | undefined)?.usage?.speed === 'fast') return 'fast';
  const openaiTier = (providerMetadata?.openai as { serviceTier?: unknown } | undefined)?.serviceTier;
  if (typeof openaiTier !== 'string' || openaiTier === 'default') return undefined;
  // OpenAI renamed its priority tier to fast, but models up to GPT-5.6 still report `priority`.
  return openaiTier === 'priority' ? 'fast' : openaiTier;
}

interface GoogleUsageMetadata {
  cachedContentTokenCount?: number;
  thoughtsTokenCount?: number;
}

interface GoogleMetadata {
  usageMetadata?: GoogleUsageMetadata;
}

export interface OpenRouterCostResult {
  total: number;
  usedCost: boolean;
  usedUpstreamCost: boolean;
}

/**
 * For non-BYOK requests, `usage.cost` is the complete OpenRouter charge and
 * `usage.costDetails.upstreamInferenceCost` is only its upstream breakdown. For BYOK requests,
 * the upstream cost is billed separately and must be added to OpenRouter's own `usage.cost`.
 *
 * OpenRouter reports `usage.is_byok` on the wire, but published `@openrouter/ai-sdk-provider`
 * versions drop it from `providerMetadata.openrouter.usage`. When `isByok` is present it is
 * authoritative. When it is absent, only the unambiguous shapes are used: a non-BYOK response
 * reports an upstream cost that is absent, zero, or equal to `cost`, and a BYOK response reports
 * a zero `cost` with a positive upstream cost. Any other combination falls back to model price
 * inference rather than double-counting a non-BYOK charge or under-reporting a BYOK one.
 */
export function extractOpenRouterCost(providerMetadata?: ProviderMetadata): OpenRouterCostResult | undefined {
  const usage = providerMetadata?.openrouter?.usage;
  if (!usage || typeof usage !== 'object' || Array.isArray(usage)) return undefined;

  const cost = usage.cost;
  const isByok = usage.isByok;
  const costDetails = usage.costDetails;
  const upstreamCost =
    costDetails && typeof costDetails === 'object' && !Array.isArray(costDetails)
      ? costDetails.upstreamInferenceCost
      : undefined;

  const isValid = (value: unknown): value is number =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0;

  if ((cost != null && !isValid(cost)) || (upstreamCost != null && !isValid(upstreamCost))) return undefined;
  const validCost = isValid(cost) ? cost : undefined;
  const validUpstreamCost = isValid(upstreamCost) ? upstreamCost : undefined;

  const byok = typeof isByok === 'boolean' ? isByok : inferByok(validCost, validUpstreamCost);
  if (byok === undefined) return undefined;

  if (!byok) {
    if (validCost === undefined) return undefined;
    return { total: validCost, usedCost: true, usedUpstreamCost: false };
  }

  if (validCost === undefined && validUpstreamCost === undefined) return undefined;
  const total = (validCost ?? 0) + (validUpstreamCost ?? 0);
  if (!Number.isFinite(total)) return undefined;

  return {
    total,
    usedCost: validCost !== undefined,
    usedUpstreamCost: validUpstreamCost !== undefined,
  };
}

/**
 * Infer the BYOK mode from the cost fields alone. Returns `undefined` when the shape is
 * ambiguous, so the caller falls back to model price inference.
 */
function inferByok(cost: number | undefined, upstreamCost: number | undefined): boolean | undefined {
  if (cost === undefined) return undefined;
  // Non-BYOK: the upstream breakdown is absent, zero, or a copy of the total charge.
  if (upstreamCost === undefined || upstreamCost === 0 || upstreamCost === cost) return false;
  // BYOK inside the free allowance: OpenRouter charges nothing and the upstream key pays.
  if (cost === 0) return true;
  // A positive OpenRouter surcharge next to a different positive upstream charge could be
  // either a BYOK surcharge (sum) or a non-BYOK breakdown (do not sum).
  return undefined;
}

interface V3InputUsage {
  total?: number;
  noCache?: number;
  cacheRead?: number;
  cacheWrite?: number;
}

interface V3RawUsage {
  inputTokens?: V3InputUsage;
}

function isV3RawUsage(raw: unknown): raw is V3RawUsage {
  return typeof raw === 'object' && raw !== null && 'inputTokens' in raw;
}

/**
 * AI SDK aggregated input token details.
 * Available on totalUsage in multi-step runs - properly summed across all steps.
 */
interface AISdkInputTokenDetails {
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
}

/**
 * Null-safe check: returns true if value is a number (including 0).
 */
function isDefined(value: unknown): value is number {
  return value != null;
}

/**
 * Extracts and normalizes token usage from AI SDK response, including
 * provider-specific cache tokens from providerMetadata.
 *
 * Cache token extraction priority (highest to lowest):
 * 1. AI SDK aggregated inputTokenDetails (properly summed across all steps in multi-step runs)
 * 2. Mastra-aggregated top-level usage fields (usage.cachedInputTokens, usage.cacheCreationInputTokens) -
 *    summed across steps by RunOutput, so they are correct for multi-step runs.
 * 3. Provider-specific providerMetadata (accurate for single-step, LAST STEP ONLY in multi-step).
 *
 * Handles:
 * - OpenAI: cachedInputTokens in usage object
 * - Anthropic: cacheCreationInputTokens, cacheReadInputTokens in providerMetadata.anthropic
 * - Google/Gemini: cachedContentTokenCount, thoughtsTokenCount in providerMetadata.google.usageMetadata
 * - OpenRouter: Uses OpenAI-compatible structure (cache tokens in usage)
 *
 * Kept in sync with `packages/core/src/observability/usage.ts` (duplicated so exporters do not need a newer core).
 * Change both copies together; `usage.parity.test.ts` fails if they drift.
 *
 * @param usage - The LanguageModelV2Usage from AI SDK response
 * @param providerMetadata - Optional provider-specific metadata
 * @returns UsageStats with inputDetails and outputDetails
 */
export function extractUsageMetrics(usage?: LanguageModelUsage, providerMetadata?: ProviderMetadata): UsageStats {
  if (!usage) {
    return {};
  }

  const inputDetails: InputTokenDetails = {};
  const outputDetails: OutputTokenDetails = {};

  let inputTokens = usage.inputTokens;
  const outputTokens = usage.outputTokens;

  // ===== AI SDK aggregated format (inputTokenDetails) =====
  // In multi-step runs, providerMetadata only reflects the LAST step.
  // AI SDK's inputTokenDetails is properly aggregated across all steps,
  // so we prefer it as the primary source for cache tokens.
  const aiSdkDetails = (usage as { inputTokenDetails?: AISdkInputTokenDetails }).inputTokenDetails;

  if (isDefined(aiSdkDetails?.cacheReadTokens)) {
    inputDetails.cacheRead = aiSdkDetails.cacheReadTokens;
  }
  if (isDefined(aiSdkDetails?.cacheWriteTokens)) {
    inputDetails.cacheWrite = aiSdkDetails.cacheWriteTokens;
  }

  // Mastra-aggregated fields — summed across steps by RunOutput; prefer over per-step providerMetadata.
  if (!isDefined(inputDetails.cacheRead) && isDefined(usage.cachedInputTokens)) {
    inputDetails.cacheRead = usage.cachedInputTokens;
  }
  if (isDefined(usage.cacheCreationInputTokens5m)) {
    inputDetails.cacheWrite5m = usage.cacheCreationInputTokens5m;
  }
  if (isDefined(usage.cacheCreationInputTokens1h)) {
    inputDetails.cacheWrite1h = usage.cacheCreationInputTokens1h;
  }
  if (!isDefined(inputDetails.cacheWrite) && isDefined(usage.cacheCreationInputTokens)) {
    inputDetails.cacheWrite = usage.cacheCreationInputTokens;
  }
  // Anthropic cache-creation TTL split. @ai-sdk/anthropic never sets `cacheCreation`; the split
  // arrives raw as `cache_creation` on providerMetadata.anthropic.usage and on usage.raw.
  const anthropic = providerMetadata?.anthropic as AnthropicMetadata | undefined;
  const cacheCreation =
    anthropic?.cacheCreation ??
    anthropic?.usage?.cache_creation ??
    (usage.raw as { cache_creation?: AnthropicCacheCreation } | undefined)?.cache_creation;
  const cacheWrite5m = cacheCreation?.ephemeral_5m_input_tokens ?? cacheCreation?.ephemeral5mInputTokens;
  const cacheWrite1h = cacheCreation?.ephemeral_1h_input_tokens ?? cacheCreation?.ephemeral1hInputTokens;
  if (!isDefined(inputDetails.cacheWrite5m) && isDefined(cacheWrite5m)) {
    inputDetails.cacheWrite5m = cacheWrite5m;
  }
  if (!isDefined(inputDetails.cacheWrite1h) && isDefined(cacheWrite1h)) {
    inputDetails.cacheWrite1h = cacheWrite1h;
  }
  if (
    !isDefined(inputDetails.cacheWrite) &&
    (isDefined(inputDetails.cacheWrite5m) || isDefined(inputDetails.cacheWrite1h))
  ) {
    inputDetails.cacheWrite = (inputDetails.cacheWrite5m ?? 0) + (inputDetails.cacheWrite1h ?? 0);
  }

  // reasoningTokens from usage (OpenAI o1 models)
  if (isDefined(usage.reasoningTokens)) {
    outputDetails.reasoning = usage.reasoningTokens;
  }

  // ===== Anthropic =====
  // inputTokens does NOT include cache tokens - need to sum them
  if (anthropic) {
    const rawV3InputUsage = isV3RawUsage(usage.raw) ? usage.raw.inputTokens : undefined;
    const hasV3CachedTotals =
      rawV3InputUsage?.total !== undefined &&
      (rawV3InputUsage.cacheRead !== undefined || rawV3InputUsage.cacheWrite !== undefined);

    if (!isDefined(inputDetails.cacheRead) && isDefined(anthropic.cacheReadInputTokens)) {
      inputDetails.cacheRead = anthropic.cacheReadInputTokens;
    }
    if (!isDefined(inputDetails.cacheWrite) && isDefined(anthropic.cacheCreationInputTokens)) {
      inputDetails.cacheWrite = anthropic.cacheCreationInputTokens;
    }

    // Skip adjustment when inputTokens already includes cache tokens (V3 raw or any positive Mastra-aggregated cache field).
    const inputAlreadyIncludesCache =
      hasV3CachedTotals ||
      (isDefined(usage.cachedInputTokens) && usage.cachedInputTokens > 0) ||
      (isDefined(usage.cacheCreationInputTokens) && usage.cacheCreationInputTokens > 0);

    if (!inputAlreadyIncludesCache && (isDefined(inputDetails.cacheRead) || isDefined(inputDetails.cacheWrite))) {
      inputTokens = (usage.inputTokens ?? 0) + (inputDetails.cacheRead ?? 0) + (inputDetails.cacheWrite ?? 0);
    }
  }

  // ===== Google/Gemini =====
  // Cache tokens and thoughts are in providerMetadata.google.usageMetadata
  const google = providerMetadata?.google as GoogleMetadata | undefined;

  if (google?.usageMetadata) {
    if (!isDefined(inputDetails.cacheRead) && isDefined(google.usageMetadata.cachedContentTokenCount)) {
      inputDetails.cacheRead = google.usageMetadata.cachedContentTokenCount;
    }
    // Gemini "thoughts" are similar to reasoning tokens
    if (isDefined(google.usageMetadata.thoughtsTokenCount)) {
      outputDetails.reasoning = google.usageMetadata.thoughtsTokenCount;
    }
  }

  if (isDefined(inputTokens)) {
    inputDetails.text = Math.max(
      0,
      inputTokens - sumDefinedValues(inputDetails, ['cacheRead', 'cacheWrite', 'audio', 'image']),
    );
  }

  if (isDefined(outputTokens)) {
    outputDetails.text = Math.max(0, outputTokens - sumDefinedValues(outputDetails, ['reasoning', 'audio', 'image']));
  }

  // Build the final UsageStats object
  const result: UsageStats = {
    inputTokens,
    outputTokens,
  };

  // Only include details if there's data
  if (Object.keys(inputDetails).length > 0) {
    result.inputDetails = inputDetails;
  }
  if (Object.keys(outputDetails).length > 0) {
    result.outputDetails = outputDetails;
  }

  return result;
}

function sumDefinedValues<T extends object, K extends keyof T>(obj: T, keys: K[]): number {
  return keys.reduce((sum, key) => sum + ((obj[key] as number | undefined) ?? 0), 0);
}

function addOptional(a: number | undefined, b: number | undefined): number | undefined {
  if (a === undefined && b === undefined) return undefined;
  return (a ?? 0) + (b ?? 0);
}

function mergeInputDetails(
  a: InputTokenDetails | undefined,
  b: InputTokenDetails | undefined,
): InputTokenDetails | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  return {
    text: addOptional(a.text, b.text),
    cacheRead: addOptional(a.cacheRead, b.cacheRead),
    cacheWrite: addOptional(a.cacheWrite, b.cacheWrite),
    cacheWrite5m: addOptional(a.cacheWrite5m, b.cacheWrite5m),
    cacheWrite1h: addOptional(a.cacheWrite1h, b.cacheWrite1h),
    audio: addOptional(a.audio, b.audio),
    image: addOptional(a.image, b.image),
  };
}

function mergeOutputDetails(
  a: OutputTokenDetails | undefined,
  b: OutputTokenDetails | undefined,
): OutputTokenDetails | undefined {
  if (!a) return b ? { ...b } : undefined;
  if (!b) return { ...a };
  return {
    text: addOptional(a.text, b.text),
    reasoning: addOptional(a.reasoning, b.reasoning),
    audio: addOptional(a.audio, b.audio),
    image: addOptional(a.image, b.image),
  };
}

/**
 * Sum two UsageStats into a new one. Treats undefined fields as zero when
 * the other side has a value, and preserves undefined when both are absent.
 * Used to roll up internal model-generation usage onto a visible ancestor
 * span so cost / token attribution survives internal-span filtering.
 */
export function addUsageStats(a: UsageStats | undefined, b: UsageStats): UsageStats {
  if (!a) {
    return {
      ...b,
      inputDetails: b.inputDetails ? { ...b.inputDetails } : undefined,
      outputDetails: b.outputDetails ? { ...b.outputDetails } : undefined,
    };
  }
  return {
    inputTokens: addOptional(a.inputTokens, b.inputTokens),
    outputTokens: addOptional(a.outputTokens, b.outputTokens),
    inputDetails: mergeInputDetails(a.inputDetails, b.inputDetails),
    outputDetails: mergeOutputDetails(a.outputDetails, b.outputDetails),
  };
}
