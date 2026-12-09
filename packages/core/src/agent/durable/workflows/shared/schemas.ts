import { z } from 'zod';

import { CONTINUATION_STOP_CAUSES } from '../../../../loop/shared/continuation-core';
import type { SpanTermination } from '../../../../observability/types/outcome';
import type { ProviderMetadata } from '../../../../stream/types';

/**
 * Shared Zod schemas for durable agentic workflows.
 *
 * These schemas are used by:
 * - Core DurableAgent workflow
 * - Inngest durable agent workflow
 * - Evented durable agent workflow (future)
 */

/**
 * Returns the path of the first value that would not survive a JSON round trip
 * (functions, symbols, bigints, non-finite numbers, class instances, cycles, and
 * `undefined` array items), or undefined if the value is JSON-safe. Undefined
 * object properties are allowed (JSON drops them), and so are Dates: the workflow
 * snapshot codec round-trips them.
 */
function findNonJsonSafePath(value: unknown, path: string, ancestors: Set<object>): string | undefined {
  if (value === null || value === undefined) return undefined;
  const type = typeof value;
  if (type === 'string' || type === 'boolean') return undefined;
  if (type === 'number') return Number.isFinite(value) ? undefined : path || '<root>';
  if (type !== 'object') return path || '<root>';
  if (value instanceof Date) return undefined;
  // Only objects on the current path form a cycle; shared references are fine.
  if (ancestors.has(value as object)) return path || '<root>';
  ancestors.add(value as object);
  try {
    if (Array.isArray(value)) {
      for (let i = 0; i < value.length; i++) {
        const itemPath = `${path}[${i}]`;
        if (value[i] === undefined) return itemPath;
        const bad = findNonJsonSafePath(value[i], itemPath, ancestors);
        if (bad) return bad;
      }
      return undefined;
    }
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return path || '<root>';
    for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
      const bad = findNonJsonSafePath(child, path ? `${path}.${key}` : key, ancestors);
      if (bad) return bad;
    }
    return undefined;
  } finally {
    ancestors.delete(value as object);
  }
}

export function isJsonSafe(value: unknown): boolean {
  return findNonJsonSafePath(value, '', new Set()) === undefined;
}

/**
 * Schema for the serialized durable options carried in workflow input. These
 * options cross step boundaries (and processes) as JSON, so live objects such
 * as Zod schemas must be converted before they get here — otherwise they are
 * silently mangled by the round trip.
 */
export const durableOptionsSchema = z.any().superRefine((value, ctx) => {
  const badPath = findNonJsonSafePath(value, '', new Set());
  if (badPath) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: `Durable agent options must be JSON-safe; found a non-serializable value at options.${badPath}`,
    });
  }
});

/**
 * Schema for model configuration
 */
export const modelConfigSchema = z.object({
  provider: z.string(),
  modelId: z.string(),
  specificationVersion: z.string().optional(),
  settings: z.record(z.string(), z.any()).optional(),
  providerOptions: z.record(z.string(), z.any()).optional(),
});

/**
 * Schema for model list entry (fallback support)
 */
export const modelListEntrySchema = z.object({
  id: z.string(),
  config: z.object({
    provider: z.string(),
    modelId: z.string(),
    specificationVersion: z.string().optional(),
    originalConfig: z.union([z.string(), z.record(z.string(), z.any())]).optional(),
    settings: z.record(z.string(), z.any()).optional(),
    providerOptions: z.record(z.string(), z.any()).optional(),
  }),
  maxRetries: z.number(),
  enabled: z.boolean(),
});

/**
 * Type for accumulated usage. Keys stay present in memory so the value can be
 * passed to usage consumers, while JSON serialization may omit unknown values.
 */
export type AccumulatedUsage = {
  inputTokens: number | undefined;
  outputTokens: number | undefined;
  totalTokens: number | undefined;
  cachedInputTokens?: number;
  cacheCreationInputTokens?: number;
  reasoningTokens?: number;
};

/**
 * Schema for accumulated usage across iterations
 */
export const accumulatedUsageSchema = z.object({
  inputTokens: z.number().optional(),
  outputTokens: z.number().optional(),
  totalTokens: z.number().optional(),
  cachedInputTokens: z.number().optional(),
  cacheCreationInputTokens: z.number().optional(),
  reasoningTokens: z.number().optional(),
}) as z.ZodType<AccumulatedUsage>;

/**
 * One response: the provider's id and model for it, the configured model that
 * answered, and the cost the provider reported for it.
 */
export const responseRecordSchema = z.object({
  id: z.string().optional(),
  modelId: z.string().optional(),
  servedBy: z.object({ provider: z.string(), modelId: z.string() }).optional(),
  reportedCost: z.custom<ProviderMetadata>().optional(),
});

export type ResponseRecord = z.infer<typeof responseRecordSchema>;

/**
 * Schema for output from the durable agentic workflow
 */
export const durableAgenticOutputSchema = z.object({
  messageListState: z.any(),
  messageId: z.string(),
  stepResult: z.any(),
  output: z.object({
    text: z.string().optional(),
    usage: z.any(),
    steps: z.array(z.any()),
  }),
  state: z.any(),
  tracingTermination: z.custom<SpanTermination>().optional(),
  stopCause: z.enum(CONTINUATION_STOP_CAUSES).optional(),
});

/**
 * Base schema for durable agentic workflow input.
 * Implementations can extend this with additional fields.
 */
export const baseDurableAgenticInputSchema = z.object({
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string().optional(),
  signalsStored: z.boolean().optional(),
  messageListState: z.any(),
  toolsMetadata: z.array(z.any()),
  modelConfig: modelConfigSchema,
  options: durableOptionsSchema,
  state: z.any(),
  messageId: z.string(),
  inputTripwire: z
    .object({
      reason: z.string(),
      retry: z.boolean().optional(),
      processorId: z.string().optional(),
      metadata: z.unknown().optional(),
    })
    .optional(),
});

/**
 * Base schema for iteration state.
 * Implementations can extend this with additional fields.
 */
export const baseIterationStateSchema = z.object({
  // Original input fields
  runId: z.string(),
  agentId: z.string(),
  agentName: z.string().optional(),
  signalsStored: z.boolean().optional(),
  // Absent when the run keeps the transcript in workflow state.
  messageListState: z.any().optional(),
  // Immutable untagged system-message baseline captured before the first
  // iteration. Each model attempt restores it before input-step processors run.
  // This and `toolsMetadata` and `agentSpanData` are absent when the run keeps
  // them in workflow state (see loadRunConstants).
  initialUntaggedSystemMessages: z.array(z.any()).optional(),
  toolsMetadata: z.array(z.any()).optional(),
  modelConfig: z.any(),
  options: durableOptionsSchema,
  state: z.any(),
  messageId: z.string(),
  // JSON-safe snapshot of the caller's requestContext.entries(), carried
  // across every iteration so steps that rebuild runtime state from the Mastra
  // instance resolve with the same request context on iteration N as on
  // iteration 1. Dropping it here silently falls back to an empty context.
  requestContextEntries: z.record(z.string(), z.any()).optional(),
  inputTripwire: baseDurableAgenticInputSchema.shape.inputTripwire,
  // Iteration tracking
  iterationCount: z.number(),
  // Absent when the run keeps its step records in workflow state.
  accumulatedSteps: z.array(z.any()).optional(),
  accumulatedUsage: accumulatedUsageSchema,
  // Identifies states whose usage accumulator preserves unknown counters. Older
  // states have no marker and may contain partial totals presented as complete.
  usageAggregationVersion: z.literal(1).optional(),
  // Run-total usage that MODEL_GENERATION spans ended by a suspension already recorded; the
  // segment that finishes the run reports the rest. Absent on runs that started before this
  // field existed, whose final step reports the whole run as before.
  generationReportedUsage: accumulatedUsageSchema.optional(),
  // How many of the run's steps that usage covers.
  generationReportedSteps: z.number().optional(),
  // Last step result for continuation check
  lastStepResult: z.any().optional(),
  // Set when a chunk hook (`processToolResult` or `processOutputStream`) aborted the
  // run. Finalization applies the hook's `persist` to the whole turn.
  chunkTripwire: z
    .object({
      reason: z.string(),
      retry: z.boolean().optional(),
      metadata: z.unknown().optional(),
      processorId: z.string().optional(),
      persist: z.enum(['none', 'partial']).optional(),
    })
    .optional(),
  // Step-finish waits here until the loop's continuation policy resolves.
  deferredStepFinishChunk: z.any().optional(),
  // Background task tracking
  backgroundTaskPending: z.boolean().optional(),
  // Set when a delegation hook calls ctx.bail() — signals the loop to stop
  delegationBailed: z.boolean().optional(),
  // Set when the total deadline aborted a tool call — the loop stops and the run ends as the deadline
  deadlineTimeout: z.object({ timeoutType: z.literal('total'), timeoutMs: z.number() }).optional(),
  // Set when abort() stopped a tool call — the loop stops and the run ends as aborted
  runAborted: z.boolean().optional(),
  // A step wrote a tripwire part to the run's produced thread stream: nothing more of the stream goes to the thread
  threadTripwire: z.boolean().optional(),
  // Set when onIterationComplete returns { continue: false, feedback } — allows
  // one more LLM turn with the feedback, then stops on the next predicate eval.
  pendingFeedbackStop: z.boolean().optional(),
  // The response messages the run's step-finish events have sent (see agent/streams/response-messages.ts)
  responseMessagesCursor: z
    .object({
      producer: z.string(),
      seq: z.number(),
      fingerprints: z.array(z.string()),
      wholeListSize: z.number().optional(),
      sentSinceWholeList: z.number().optional(),
    })
    .optional(),
  // Span data, carried unchanged so every iteration shares one trace
  agentSpanData: z.any().optional(),
  modelSpanData: z.any().optional(),
  // First chunk clock, carried so the final step can end the generation and AGENT_RUN with it
  completionStartTime: z.coerce.date().optional(),
  // Time to first token of the inference that streamed that chunk, carried the same way
  timeToFirstTokenMs: z.number().optional(),
  // Provider id and model of the latest response, carried the same way
  lastResponse: responseRecordSchema.optional(),
  // The cost each step's provider reported, one entry per step record
  reportedCosts: z.array(z.custom<ProviderMetadata>().nullable()).optional(),
  // How the run ended, as decided at the runtime boundary. Carried in the state so the
  // final step can end the root spans with the real outcome on a worker that never held
  // the deciding process's run-registry entry.
  tracingStopCause: z.enum(CONTINUATION_STOP_CAUSES).optional(),
  tracingTermination: z.custom<SpanTermination>().optional(),
  tracingDelegationFailure: z.custom<SpanTermination>().optional(),
});

/**
 * Type for the base iteration state
 */
export type BaseIterationState = z.infer<typeof baseIterationStateSchema>;
