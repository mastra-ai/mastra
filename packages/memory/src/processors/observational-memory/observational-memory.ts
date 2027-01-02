import type { MastraDBMessage, MessageList, ModelWithRetries } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import { coreFeatures } from '@mastra/core/features';
import type { MastraModelConfig, WidenModelId } from '@mastra/core/llm';
import { modelSupportsTemperature, resolveModelConfig } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import type { StorageThreadType } from '@mastra/core/memory';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { ProcessorContext, ProcessorStreamWriter } from '@mastra/core/processors';
import { MessageHistory } from '@mastra/core/processors';
import { RequestContext } from '@mastra/core/request-context';
import type {
  BufferedObservationChunk,
  MemoryStorage,
  ObservationalMemoryRecord,
  ObservationalMemoryHistoryOptions,
  SwapBufferedToActiveResult,
} from '@mastra/core/storage';
import type { ProviderMetadata } from '@mastra/core/stream';
import xxhash from 'xxhash-wasm';

import {
  createThreadBranchError,
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  persistGeneratedMessages,
  persistMessagesWithThreadCreation,
} from '../../branching/core-compat';
import { compareMessageTuples, parseThreadBranchMetadata, resourceHasBranch } from '../../branching/lineage';
import { getThreadBranchParticipation } from '../../branching/query';
import type { Memory } from '../../index';
import { WORKING_MEMORY_STATE_ID } from '../working-memory-state/processor';
import { getMarkerActivationTTL, resolveActivationTTL } from './activation-ttl';
import { resolveAutoModelId } from './auto-model';
import { BufferingCoordinator } from './buffering-coordinator';
import { composeObservationExtractors, composeReflectionExtractors } from './built-in-extractors';
import { runOMCommit, runOMFlagWrite } from './commit-queue';
import {
  OBSERVATIONAL_MEMORY_DEFAULTS,
  getObservationContextPrompt,
  OBSERVATION_CONTEXT_INSTRUCTIONS,
  getRetrievalInstructions,
} from './constants';

/**
 * Returns the parts from the latest step of a message (after the last step-start marker).
 * If no step-start marker exists, returns all parts.
 */
/** Re-reads of the head after an activation swap hit a generation retired by a reflection. */
const MAX_ACTIVATION_RETIRED_RETRIES = 3;

/** Counted parts a stored part is checked against when token counts are written back. */
const MAX_WRITEBACK_CANDIDATES = 32;
/** Threads whose boundary cursor one instance keeps, so later steps don't read the thread again. */
const MAX_REMEMBERED_CURSORS = 1000;

export function getLatestStepParts(parts: MastraDBMessage['content']['parts']): MastraDBMessage['content']['parts'] {
  for (let i = parts.length - 1; i >= 0; i--) {
    if (parts[i]?.type === 'step-start') {
      return parts.slice(i + 1);
    }
  }
  return parts;
}

/**
 * Returns true for persisted Working Memory state signals (`role: 'signal'`,
 * `signal.type: 'state'`, `state.id: 'working-memory'`). OM must not observe these:
 * they mirror memory OM itself manages, and re-observing them creates a self-feedback
 * loop that can overwrite stored working memory (#21961). Only the working-memory lane
 * is filtered — other state lanes are outside OM's write path, so re-observing them
 * cannot corrupt OM-managed state; excluding them broadly is a separate decision.
 */
function isWorkingMemoryStateSignal(message: MastraDBMessage): boolean {
  if (message.role !== 'signal') return false;

  const signal = message.content.metadata?.signal;
  if (!signal || typeof signal !== 'object' || Array.isArray(signal)) return false;

  const signalRecord = signal as Record<string, unknown>;
  // Mirror core's mastraDBMessageToSignal: signal.type with fallback to top-level message.type
  const signalType = signalRecord.type ?? (message as { type?: unknown }).type;
  if (signalType !== 'state') return false;

  const metadata = signalRecord.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return false;

  const state = (metadata as Record<string, unknown>).state;
  return (
    !!state &&
    typeof state === 'object' &&
    !Array.isArray(state) &&
    (state as Record<string, unknown>).id === WORKING_MEMORY_STATE_ID
  );
}

function messageHasVisibleContent(msg: MastraDBMessage): boolean {
  const content = msg.content as { parts?: Array<{ type?: string }>; content?: string };
  if (content?.parts && Array.isArray(content.parts)) {
    return content.parts.some(p => {
      const t = p?.type;
      return t && !t.startsWith('data-') && t !== 'step-start';
    });
  }
  if (content?.content) return true;
  return false;
}

/**
 * Build a messageRange string from the first and last messages that have visible
 * content.  Falls back to the full array boundaries when every message is data-only.
 */
export function buildMessageRange(messages: MastraDBMessage[]): string {
  const first = messages.find(messageHasVisibleContent) ?? messages[0]!;
  const last = [...messages].reverse().find(messageHasVisibleContent) ?? messages[messages.length - 1]!;
  return `${first.id}:${last.id}`;
}

/** The full model ID a main model was configured or labeled with, when known. */
function getModelId(model: unknown): string | undefined {
  if (typeof model === 'string') return model;
  if (model && typeof model === 'object' && 'specificationVersion' in model && 'id' in model) {
    return typeof model.id === 'string' ? model.id : undefined;
  }
  return undefined;
}

/**
 * Returns the unix-ms timestamp of the last non-data part in the last assistant
 * message, representing when the last visible LLM response completed. Used as the
 * last activity time for activateAfterIdle checks.
 */
export function getLastActivityFromMessages(messages?: MastraDBMessage[]): number | undefined {
  if (!messages) return undefined;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'assistant') {
      continue;
    }

    if (!message.content || typeof message.content === 'string') {
      return message.createdAt ? new Date(message.createdAt).getTime() : undefined;
    }

    for (let j = message.content.parts.length - 1; j >= 0; j--) {
      const part = message.content.parts[j];
      if (!part || part.type?.startsWith('data-')) {
        continue;
      }

      if (part.createdAt !== undefined) {
        return part.createdAt;
      }
    }

    return message.createdAt ? new Date(message.createdAt).getTime() : undefined;
  }

  return undefined;
}

function firstFallbackModel(fallbacks: ModelWithRetries[]): WidenModelId<ModelWithRetries['model']> {
  const model: WidenModelId<ModelWithRetries['model']> | undefined = fallbacks[0]?.model;
  return model ?? 'unknown';
}

function formatModelContext(provider?: string, modelId?: string): string | undefined {
  if (provider && modelId) {
    return `${provider}/${modelId}`;
  }

  return modelId;
}

export function getLastModelFromMessages(messages?: MastraDBMessage[]): string | undefined {
  if (!messages) return undefined;

  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (!message || message.role !== 'assistant' || !message.content || typeof message.content === 'string') {
      continue;
    }

    for (let j = message.content.parts.length - 1; j >= 0; j--) {
      const part = message.content.parts[j];
      if (part?.type === 'step-start' && typeof part.model === 'string' && part.model.length > 0) {
        return part.model;
      }
    }

    const metadata = message.content.metadata as { provider?: string; modelId?: string } | undefined;
    const model = formatModelContext(metadata?.provider, metadata?.modelId);
    if (model) {
      return model;
    }
  }

  return undefined;
}

export function getCurrentModel(model?: { provider?: string; modelId?: string }): string | undefined {
  return formatModelContext(model?.provider, model?.modelId);
}

export { didProviderChange } from './model-context';

function parseActivationTTL(
  value: number | string | false | undefined,
  fieldPath: string,
): number | 'auto' | undefined {
  if (value === undefined || value === false) {
    return undefined;
  }

  if (value === 'auto') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`${fieldPath} must be a non-negative number of milliseconds or a duration string like "5m".`);
    }
    return value;
  }

  const trimmed = value.trim();
  const match = trimmed.match(
    /^(\d+(?:\.\d+)?)\s*(ms|msec|msecs|millisecond|milliseconds|s|sec|secs|second|seconds|m|min|mins|minute|minutes|h|hr|hrs|hour|hours)$/i,
  );

  if (!match) {
    throw new Error(
      `${fieldPath} must be a non-negative number of milliseconds or a duration string like "5m" or "1hr".`,
    );
  }

  const rawAmount = match[1]!;
  const rawUnit = match[2]!;
  const amount = Number(rawAmount);
  const unit = rawUnit.toLowerCase();

  if (!Number.isFinite(amount) || amount < 0) {
    throw new Error(`${fieldPath} must be a non-negative number of milliseconds or a duration string like "5m".`);
  }

  const multiplier =
    unit === 'ms' || unit === 'msec' || unit === 'msecs' || unit === 'millisecond' || unit === 'milliseconds'
      ? 1
      : unit === 's' || unit === 'sec' || unit === 'secs' || unit === 'second' || unit === 'seconds'
        ? 1_000
        : unit === 'm' || unit === 'min' || unit === 'mins' || unit === 'minute' || unit === 'minutes'
          ? 60_000
          : 3_600_000;

  return amount * multiplier;
}

/**
 * Parse an `activateAfterIdle` config value: a scalar TTL, or a per-provider map
 * like `{ default: 'auto', anthropic: '1h' }`.
 */
function parseActivationTTLConfig(
  value: ActivationTTL | undefined,
  fieldPath: string,
): ResolvedActivationTTL | ParsedActivationTTLMap | undefined {
  if (typeof value !== 'object') {
    return parseActivationTTL(value, fieldPath);
  }

  if (value === null || Array.isArray(value)) {
    throw new Error(
      `${fieldPath} must be a TTL value or an object of per-provider TTLs, e.g. { default: 'auto', anthropic: '1h' }.`,
    );
  }

  const entries = Object.entries(value).filter(([, entryValue]) => entryValue !== undefined);
  if (entries.length === 0) {
    throw new Error(
      `${fieldPath} must set at least one provider or "default" when using per-provider TTLs, e.g. { default: 'auto', anthropic: '1h' }.`,
    );
  }

  // Null prototype so a JSON-sourced "__proto__" key is stored as a provider, not swallowed by the prototype setter.
  const parsed: ParsedActivationTTLMap = { providers: Object.create(null) };
  const seenKeys = new Set<string>();

  for (const [rawKey, entryValue] of entries) {
    const key = rawKey.trim().toLowerCase();
    const entryPath = `${fieldPath}.${rawKey}`;

    if (!key) {
      throw new Error(`${fieldPath} contains an empty provider key.`);
    }
    if (key.includes('.') || key.includes('/')) {
      throw new Error(
        `${entryPath} is not a valid provider key. Use the provider name before the first ".", e.g. "anthropic" instead of "anthropic.messages".`,
      );
    }
    if (seenKeys.has(key)) {
      throw new Error(`${entryPath} duplicates another key in ${fieldPath}. Provider keys are case-insensitive.`);
    }
    seenKeys.add(key);

    if (entryValue !== false && typeof entryValue !== 'number' && typeof entryValue !== 'string') {
      throw new Error(
        `${entryPath} must be a non-negative number of milliseconds, a duration string like "5m" or "1hr", "auto", or false.`,
      );
    }

    const ttl = entryValue === false ? false : parseActivationTTL(entryValue, entryPath)!;
    if (key === 'default') {
      if (ttl !== false) {
        parsed.default = ttl;
      }
    } else {
      parsed.providers[key] = ttl;
    }
  }

  return parsed;
}

import { addObservationDateGaps, buildObservationDateHints } from './date-utils';
import { omDebug, omError } from './debug';
import {
  applyReflectionValuesToThreadMetadata,
  buildExtractedValueContextSections,
  getPriorExtractedValues,
} from './extracted-values';
import { readNewestWindow, readThreadWindow, trimToNewestWindow } from './history-window';
import { createBufferingStartMarker, createActivationMarker } from './markers';
import {
  findLastCompletedObservationBoundary,
  getUnobservedParts,
  getBufferedChunks,
  getDurableObservedMessageIds,
  getListedMessageIds,
  mergeObservedMessageCursor,
  getObservableMessages,
  isBoundaryMessageKnown,
  isMessageAtOrBeforeCursor,
  stripThreadTags,
  withDurableObservationCursor,
} from './message-utils';
import type { ObservedMessageCursor } from './message-utils';
import { ModelByInputTokens } from './model-by-input-tokens';
import { didProviderChange as hasProviderChanged } from './model-context';
import { renderObservationGroupsForReflection, wrapInObservationGroup } from './observation-groups';
import { ObservationStrategy } from './observation-strategies/index';
import { resolveThreadTitleUpdate } from './observation-strategies/thread-title';
import type { ObservationRunResult } from './observation-strategies/types';
import { ObservationTurn } from './observation-turn/index';
import type { ObservationTurnHooks } from './observation-turn/types';
import { optimizeObservationsForContext, formatMessagesForObserver } from './observer-agent';
import { ObserverRunner } from './observer-runner';
import { registerOp, unregisterOp, isOpActiveInProcess } from './operation-registry';
import type { CompressionLevel } from './reflector-agent';
import { isReflectionApplied, ReflectorRunner } from './reflector-runner';
import { isOmReproCaptureEnabled, writeObserverExchangeReproCapture } from './repro-capture';
import { RETRY_CONFIG } from './retry';
import { samePartExceptTokenEstimate } from './same-part-content';
import { removeThreadObservationState } from './thread-state';
import {
  calculateDynamicThreshold,
  calculateProjectedMessageRemoval,
  getMaxThreshold,
  resolveActivationRatio,
  resolveBlockAfter,
  resolveBufferTokens,
} from './thresholds';
import { TokenCounter } from './token-counter';
import type { TokenCounterModelContext } from './token-counter';
import { applyTextTransform } from './transform-hooks';
import type {
  DataOmStatusPart,
  ObservationDebugEvent,
  ObservationalMemoryConfig,
  ObservationalMemoryModel,
  WidenedObservationalMemoryModel,
  ObserveHookContext,
  ObserveHookUsage,
  ObserveHooks,
  ObserveLifecycleHooks,
  ObserveTrigger,
  ResolvedObservationConfig,
  ResolvedReflectionConfig,
  ThresholdRange,
  ObservationMarkerConfig,
  ObservationModelContext,
  ActivationTTL,
  ParsedActivationTTLMap,
  ResolvedActivationTTL,
} from './types';
import { waitWithAbort } from './wait-with-abort';

let hasWarnedResourceScopeDeprecation = false;

type ResolvedInvocationModel = Exclude<ObservationalMemoryModel, ModelByInputTokens | 'auto'>;

type InvocationModelResolution<TModel> = {
  model: TModel;
  selectedThreshold?: number;
  routingStrategy?: 'model-by-input-tokens';
  routingThresholds?: string;
};

/**
 * ObservationalMemory - A three-agent memory system for long conversations.
 *
 * This processor:
 * 1. On input: Injects observations into context, filters out observed messages
 * 2. On output: Tracks new messages, triggers Observer/Reflector when thresholds hit
 *
 * The Actor (main agent) sees:
 * - Observations (compressed history)
 * - Suggested continuation message
 * - Recent unobserved messages
 *
 * @example
 * ```ts
 * import { ObservationalMemory } from '@mastra/memory/processors';
 *
 * // Minimal configuration
 * const om = new ObservationalMemory({ storage });
 *
 * // Full configuration
 * const om = new ObservationalMemory({
 *   storage,
 *   model: 'google/gemini-2.5-flash', // shared model for both agents
 *   shareTokenBudget: true,
 *   observation: {
 *     messageTokens: 30_000,
 *     modelSettings: { temperature: 0.3 },
 *   },
 *   reflection: {
 *     observationTokens: 40_000,
 *   },
 * });
 *
 * const agent = new Agent({
 *   inputProcessors: [om],
 *   outputProcessors: [om],
 * });
 * ```
 */
export class ObservationalMemory {
  private storage: MemoryStorage;
  private tokenCounter: TokenCounter;
  private readonly liveDateHints: boolean;
  readonly scope: 'resource' | 'thread';
  /** Whether retrieval-mode observation groups are enabled. */
  readonly retrieval: boolean;
  /** Scope the recall tool was registered with — controls which retrieval instructions are injected. */
  readonly retrievalScope: 'thread' | 'resource';
  /** Application-provided guidance appended after the native retrieval instructions. */
  private retrievalInstructions?: string;
  private retrievalSearch: boolean;
  private observationConfig: ResolvedObservationConfig;
  private reflectionConfig: ResolvedReflectionConfig;
  private onDebugEvent?: (event: ObservationDebugEvent) => void;
  readonly onIndexObservations?: (observation: {
    text: string;
    groupId: string;
    range: string;
    threadId: string;
    resourceId: string;
    observedAt?: Date;
    recordId?: string;
  }) => Promise<void>;
  /** Config-level lifecycle hooks fired for every observation/reflection cycle. */
  readonly hooks?: ObserveHooks;

  /** Execution policy for config-level hooks on manual and turn-synchronous cycles. */
  readonly hookExecution: 'non-blocking' | 'await';

  /** Observer agent runner — handles LLM calls for extracting observations. */
  readonly observer: ObserverRunner;

  /** Reflector agent runner — handles LLM calls for compressing observations. */
  readonly reflector: ReflectorRunner;

  /** Buffering state coordinator — manages static maps and buffering lifecycle. */
  readonly buffering: BufferingCoordinator;

  /** Unresolved observation blockAfter (multiplier or absolute); resolved per record. */
  private observationBlockAfterSetting: number | undefined;

  private shouldObscureThreadIds = false;
  private hasher = xxhash();
  private mastra?: Mastra;
  private readonly autoModels?: ObservationalMemoryConfig['autoModels'];
  private readonly resolveAutoModelHook?: ObservationalMemoryConfig['resolveModel'];
  private readonly canUseProvider?: ObservationalMemoryConfig['canUseProvider'];
  private memory?: Memory;

  /**
   * Track message IDs observed during this instance's lifetime.
   * Prevents re-observing messages when per-thread lastObservedAt cursors
   * haven't fully advanced past messages observed in a prior cycle.
   * @internal Used by observation strategies. Do not call directly.
   */
  observedMessageIds = new Set<string>();

  /** Internal MessageHistory for message persistence */
  private messageHistory: MessageHistory;

  /**
   * In-memory mutex for serializing observation/reflection cycles per resource/thread.
   * Prevents race conditions where two concurrent cycles could both read isObserving=false
   * before either sets it to true, leading to lost work.
   *
   * Key format: "resource:{resourceId}" or "thread:{threadId}"
   * Value: Promise that resolves when the lock is released
   *
   * NOTE: This mutex only works within a single Node.js process. For distributed
   * deployments, external locking (Redis, database locks) would be needed, or
   * accept eventual consistency (acceptable for v1).
   */
  private locks = new Map<string, Promise<void>>();

  /** The boundary cursor last read or saved for each thread. */
  private boundaryCursors = new Map<string, { recordId: string; cursor: ObservedMessageCursor }>();

  /**
   * Initial record lookup/creation promises keyed by the effective storage scope.
   * Concurrent callers share the full read-or-create operation so a stale read
   * cannot create another generation-zero record after the first insert finishes.
   * Entries are removed after both success and failure so later calls always
   * re-read storage and transient failures can be retried.
   */
  private recordInitializations = new Map<string, Promise<ObservationalMemoryRecord>>();

  /**
   * In-flight fire-and-forget background cycles (buffered observation, reflection).
   * Tracked so callers can join them via `settled()` before closing a storage
   * connection they own — otherwise a background cycle's tail statements race the close.
   */
  private pendingBackgroundWork = new Map<Promise<unknown>, string>();

  /**
   * Register fire-and-forget background work so `settled()` can join it.
   * `scope` is the conversation the work belongs to (thread/resource ids, or a lock key from
   * `buffering.getLockKey`),
   * so a scoped `settled()` can wait for one conversation without waiting for every other.
   * Returns the original promise so callers keep their own rejection handling.
   */
  trackBackgroundWork<T>(
    work: Promise<T>,
    scope: string | { threadId?: string | null; resourceId?: string | null },
  ): Promise<T> {
    const lockKey = typeof scope === 'string' ? scope : this.buffering.getLockKey(scope.threadId, scope.resourceId);
    const tracked: Promise<unknown> = work
      .catch(() => {})
      .finally(() => {
        this.pendingBackgroundWork.delete(tracked);
      });
    this.pendingBackgroundWork.set(tracked, lockKey);
    return work;
  }

  /**
   * Resolve once background observational-memory work started so far has finished.
   *
   * Pass `threadId`/`resourceId` to wait only for that conversation's work. An engine shared by
   * many busy threads may never be fully idle, so an unscoped wait can last indefinitely there.
   * A scope without the id this engine keys work on (`resourceId` for resource scope, `threadId`
   * for thread scope) can't be matched to its work, so it falls back to waiting for all work.
   *
   * Background cycles enqueue further background work (a buffered observation can
   * trigger a reflection, which runs nested agent streams), so this drains repeatedly
   * until nothing is left rather than joining a single snapshot.
   */
  async settled(scope?: { threadId?: string | null; resourceId?: string | null }): Promise<void> {
    const keyedId = this.scope === 'resource' ? scope?.resourceId : scope?.threadId;
    const lockKey = keyedId ? this.buffering.getLockKey(scope!.threadId, scope!.resourceId) : undefined;
    const pending = () =>
      [...this.pendingBackgroundWork].filter(([, key]) => lockKey === undefined || key === lockKey).map(([w]) => w);
    // Bounded so a pathologically self-retriggering cycle degrades to a warning
    // instead of hanging the caller's teardown.
    const maxDrainRounds = 100;
    for (let round = 0; round < maxDrainRounds; round++) {
      const work = pending();
      if (work.length === 0) return;
      await Promise.allSettled(work);
    }
    // Work that finished on the final round has drained; only warn if any is genuinely left.
    if (pending().length === 0) return;
    omError(`[OM:settled] background work still pending after ${maxDrainRounds} drain rounds; giving up waiting`);
  }

  /**
   * Acquire a lock for the given key, execute the callback, then release.
   * If a lock is already held, waits for it to be released before acquiring.
   */
  private async withLock<T>(key: string, fn: () => Promise<T>, abortSignal?: AbortSignal): Promise<T> {
    // Wait for any existing lock to be released
    const existingLock = this.locks.get(key);
    if (existingLock) {
      await waitWithAbort(existingLock, abortSignal);
    }

    abortSignal?.throwIfAborted();
    // Create a new lock
    let releaseLock: () => void;
    const lockPromise = new Promise<void>(resolve => {
      releaseLock = resolve;
    });
    this.locks.set(key, lockPromise);

    try {
      return await fn();
    } finally {
      // Release the lock
      releaseLock!();
      // Clean up if this is still our lock
      if (this.locks.get(key) === lockPromise) {
        this.locks.delete(key);
      }
    }
  }

  constructor(config: ObservationalMemoryConfig) {
    if (!coreFeatures.has('request-response-id-rotation')) {
      throw new Error(
        'Observational memory requires @mastra/core support for request-response-id-rotation. Please bump @mastra/core to a newer version.',
      );
    }

    // Validate that top-level model is not used together with sub-config models
    if (config.model && config.observation?.model) {
      throw new Error(
        'Cannot set both `model` and `observation.model`. Use `model` to set both agents, or set each individually.',
      );
    }
    if (config.model && config.reflection?.model) {
      throw new Error(
        'Cannot set both `model` and `reflection.model`. Use `model` to set both agents, or set each individually.',
      );
    }

    this.shouldObscureThreadIds = config.obscureThreadIds || false;
    this.storage = config.storage;
    this.liveDateHints = config.liveDateHints ?? true;
    this.scope = config.scope ?? 'thread';
    this.retrieval = Boolean(config.retrieval);
    this.retrievalScope = typeof config.retrieval === 'object' ? (config.retrieval.scope ?? 'resource') : 'resource';
    this.retrievalInstructions = typeof config.retrieval === 'object' ? config.retrieval.instructions : undefined;
    this.retrievalSearch = typeof config.retrieval === 'object' && Boolean(config.retrieval.vector);
    this.onIndexObservations = config.onIndexObservations;
    this.hooks = config.hooks;
    this.autoModels = config.autoModels;
    this.resolveAutoModelHook = config.resolveModel;
    this.canUseProvider = config.canUseProvider;
    this.hookExecution = config.hookExecution ?? 'non-blocking';
    this.mastra = config.mastra;
    this.memory = config.memory;

    // Read the model fields once into the widened type. Combining values of the public type
    // (`??` / ternaries below) makes TS subtype-reduce the model-id literal union, which grows
    // with the provider registry and eventually fails with TS2590 "union type is too complex".
    const topLevelModel: WidenedObservationalMemoryModel | undefined = config.model;
    const observationConfigModel: WidenedObservationalMemoryModel | undefined = config.observation?.model;
    const reflectionConfigModel: WidenedObservationalMemoryModel | undefined = config.reflection?.model;

    // Resolve "default" to the model default for the agent being configured.
    const resolveModel = (model: WidenedObservationalMemoryModel | undefined, defaultModel: string) =>
      model === 'default' ? defaultModel : model;

    // Resolution order: top-level model → sub-config model → the other sub-config model → auto.
    const observationModel =
      resolveModel(topLevelModel, OBSERVATIONAL_MEMORY_DEFAULTS.observation.model) ??
      resolveModel(observationConfigModel, OBSERVATIONAL_MEMORY_DEFAULTS.observation.model) ??
      resolveModel(reflectionConfigModel, OBSERVATIONAL_MEMORY_DEFAULTS.observation.model) ??
      'auto';
    const reflectionModel =
      resolveModel(topLevelModel, OBSERVATIONAL_MEMORY_DEFAULTS.reflection.model) ??
      resolveModel(reflectionConfigModel, OBSERVATIONAL_MEMORY_DEFAULTS.reflection.model) ??
      resolveModel(observationConfigModel, OBSERVATIONAL_MEMORY_DEFAULTS.reflection.model) ??
      'auto';

    // Get base thresholds first (needed for shared budget calculation)
    const messageTokens = config.observation?.messageTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.messageTokens;
    const observationTokens =
      config.reflection?.observationTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.observationTokens;
    const isSharedBudget = config.shareTokenBudget ?? false;

    const supportsDefaultTemperature = (model: WidenedObservationalMemoryModel) => {
      if (model instanceof ModelByInputTokens || typeof model === 'function') return false;

      if (typeof model === 'string') {
        return modelSupportsTemperature(model) === true;
      }

      if (
        model &&
        typeof model === 'object' &&
        'provider' in model &&
        'modelId' in model &&
        typeof model.provider === 'string' &&
        typeof model.modelId === 'string'
      ) {
        return modelSupportsTemperature(`${model.provider.split('.')[0]}/${model.modelId}`) === true;
      }

      return false;
    };
    const usesDefaultOutputTokenBudget = (model: WidenedObservationalMemoryModel | undefined) =>
      model === undefined || model === 'default' || model === 'auto' || model instanceof ModelByInputTokens;

    const observationSelectedModel = topLevelModel ?? observationConfigModel ?? reflectionConfigModel;
    const reflectionSelectedModel = topLevelModel ?? reflectionConfigModel ?? observationConfigModel;

    const observationTemperature =
      config.observation?.modelSettings?.temperature ??
      (supportsDefaultTemperature(observationModel)
        ? OBSERVATIONAL_MEMORY_DEFAULTS.observation.modelSettings.temperature
        : undefined);
    const observationDefaultMaxOutputTokens =
      config.observation?.modelSettings?.maxOutputTokens ??
      (usesDefaultOutputTokenBudget(observationSelectedModel)
        ? OBSERVATIONAL_MEMORY_DEFAULTS.observation.modelSettings.maxOutputTokens
        : undefined);

    const reflectionTemperature =
      config.reflection?.modelSettings?.temperature ??
      (supportsDefaultTemperature(reflectionModel)
        ? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.modelSettings.temperature
        : undefined);
    const reflectionDefaultMaxOutputTokens =
      config.reflection?.modelSettings?.maxOutputTokens ??
      (usesDefaultOutputTokenBudget(reflectionSelectedModel)
        ? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.modelSettings.maxOutputTokens
        : undefined);

    // Total context budget when shared budget is enabled
    const totalBudget = messageTokens + observationTokens;

    // Async buffering is disabled when:
    // - bufferTokens: false is explicitly set
    // - scope is 'resource' and the user did NOT explicitly configure async buffering
    //   (if they did, validateBufferConfig will throw a helpful error)
    const userExplicitlyConfiguredAsync =
      config.observation?.bufferTokens !== undefined ||
      config.observation?.bufferActivation !== undefined ||
      config.reflection?.bufferActivation !== undefined;
    const asyncBufferingDisabled =
      config.observation?.bufferTokens === false || (config.scope === 'resource' && !userExplicitlyConfiguredAsync);

    // shareTokenBudget is not yet compatible with async buffering (temporary limitation).
    // To use shareTokenBudget, users must explicitly disable buffering.
    if (isSharedBudget && !asyncBufferingDisabled) {
      const common =
        `shareTokenBudget requires async buffering to be disabled (this is a temporary limitation). ` +
        `Add observation: { bufferTokens: false } to your config:\n\n` +
        `  observationalMemory: {\n` +
        `    shareTokenBudget: true,\n` +
        `    observation: { bufferTokens: false },\n` +
        `  }\n`;
      if (userExplicitlyConfiguredAsync) {
        throw new Error(
          common + `\nRemove any other async buffering settings (bufferTokens, bufferActivation, blockAfter).`,
        );
      } else {
        throw new Error(
          common + `\nAsync buffering is enabled by default — this opt-out is only needed when using shareTokenBudget.`,
        );
      }
    }

    const observationActivateAfterIdle = config.observation?.activateAfterIdle ?? config.activateAfterIdle;
    const observationActivateAfterIdlePath =
      config.observation?.activateAfterIdle !== undefined ? 'observation.activateAfterIdle' : 'activateAfterIdle';

    this.observationBlockAfterSetting = asyncBufferingDisabled
      ? undefined
      : (config.observation?.blockAfter ??
        ((config.observation?.bufferTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.bufferTokens)
          ? 1.2
          : undefined));

    // Resolve observation config with defaults
    this.observationConfig = {
      model: observationModel,
      maxRetries: config.observation?.maxRetries ?? RETRY_CONFIG.maxRetries,
      failurePolicy: config.observation?.failurePolicy ?? 'abort',
      // When shared budget, store as range: min = base threshold, max = total budget
      // This allows messages to expand into unused observation space
      messageTokens: isSharedBudget ? { min: messageTokens, max: totalBudget } : messageTokens,
      shareTokenBudget: isSharedBudget,
      modelSettings: {
        ...(observationTemperature !== undefined ? { temperature: observationTemperature } : {}),
        ...(observationDefaultMaxOutputTokens !== undefined
          ? { maxOutputTokens: observationDefaultMaxOutputTokens }
          : {}),
      },
      providerOptions: config.observation?.providerOptions ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.providerOptions,
      maxTokensPerBatch:
        config.observation?.maxTokensPerBatch ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.maxTokensPerBatch,
      bufferTokens: asyncBufferingDisabled
        ? undefined
        : resolveBufferTokens(
            config.observation?.bufferTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.bufferTokens,
            config.observation?.messageTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.messageTokens,
          ),
      bufferOnIdle: config.observation?.bufferOnIdle ?? false,
      observeOnContextOverflow: config.observation?.observeOnContextOverflow ?? true,
      bufferActivation: asyncBufferingDisabled
        ? undefined
        : (config.observation?.bufferActivation ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.bufferActivation),
      activateAfterIdle: parseActivationTTLConfig(observationActivateAfterIdle, observationActivateAfterIdlePath),
      activateOnProviderChange:
        config.observation?.activateOnProviderChange ?? config.activateOnProviderChange ?? false,
      blockAfter: resolveBlockAfter(
        this.observationBlockAfterSetting,
        config.observation?.messageTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.observation.messageTokens,
      ),
      previousObserverTokens: config.observation?.previousObserverTokens ?? false,
      instruction: config.observation?.instruction,
      inputProcessors: config.observation?.inputProcessors,
      threadTitle: config.observation?.threadTitle ?? false,
      observeAttachments: config.observation?.observeAttachments ?? [
        ...OBSERVATIONAL_MEMORY_DEFAULTS.observation.observeAttachments,
      ],
      observeReasoning: config.observation?.observeReasoning ?? true,
      extractors: composeObservationExtractors({
        threadTitle: config.observation?.threadTitle ?? false,
        extract: config.observation?.extract,
        continuationHints: config.observation?.continuationHints,
      }),
    };

    // Resolve reflection config with defaults
    this.reflectionConfig = {
      model: reflectionModel,
      maxRetries: config.reflection?.maxRetries ?? RETRY_CONFIG.maxRetries,
      failurePolicy: config.reflection?.failurePolicy ?? 'abort',
      observationTokens: observationTokens,
      shareTokenBudget: isSharedBudget,
      modelSettings: {
        ...(reflectionTemperature !== undefined ? { temperature: reflectionTemperature } : {}),
        ...(reflectionDefaultMaxOutputTokens !== undefined
          ? { maxOutputTokens: reflectionDefaultMaxOutputTokens }
          : {}),
      },
      providerOptions: config.reflection?.providerOptions ?? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.providerOptions,
      bufferActivation: asyncBufferingDisabled
        ? undefined
        : (config?.reflection?.bufferActivation ?? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.bufferActivation),
      activateAfterIdle: parseActivationTTLConfig(config.reflection?.activateAfterIdle, 'reflection.activateAfterIdle'),
      activateOnProviderChange: config.reflection?.activateOnProviderChange ?? false,
      blockAfter: asyncBufferingDisabled
        ? undefined
        : resolveBlockAfter(
            config.reflection?.blockAfter ??
              ((config.reflection?.bufferActivation ?? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.bufferActivation)
                ? 1.2
                : undefined),
            config.reflection?.observationTokens ?? OBSERVATIONAL_MEMORY_DEFAULTS.reflection.observationTokens,
          ),
      instruction: config.reflection?.instruction,
      inputProcessors: config.reflection?.inputProcessors,
      extractors: composeReflectionExtractors({
        extract: config.reflection?.extract,
        continuationHints: config.reflection?.continuationHints,
      }),
    };

    this.tokenCounter = new TokenCounter({
      model: typeof observationModel === 'string' ? observationModel : undefined,
      apiKeys: config.observation?.tokenCounting?.apiKeys,
    });
    this.onDebugEvent = config.onDebugEvent;

    // Create internal MessageHistory for message persistence
    // OM handles message saving itself (in processOutputStep) instead of relying on
    // the Memory class's MessageHistory processor
    this.messageHistory = new MessageHistory({
      storage: this.storage,
      persistMessages: config.memory
        ? (input, generatedMessageIds) =>
            persistMessagesWithThreadCreation(
              config.memory!,
              { ...input, generatedTimestampSource: 'message-list' },
              generatedMessageIds,
            )
        : undefined,
      persistMessagesCreatesThread: config.memory?.supportsThreadBranching ?? false,
    });

    this.observer = new ObserverRunner({
      observationConfig: this.observationConfig,
      observedMessageIds: this.observedMessageIds,
      resolveModel: (inputTokens, options) => this.resolveObservationModel(inputTokens, options),
      tokenCounter: this.tokenCounter,
      mastra: config.mastra,
      memory: this.memory,
      hooks: this.hooks,
    });

    this.buffering = new BufferingCoordinator({
      observationConfig: this.observationConfig,
      reflectionConfig: this.reflectionConfig,
      scope: this.scope,
    });

    this.reflector = new ReflectorRunner({
      reflectionConfig: this.reflectionConfig,
      observationConfig: this.observationConfig,
      tokenCounter: this.tokenCounter,
      storage: this.storage,
      scope: this.scope,
      buffering: this.buffering,
      emitDebugEvent: e => this.emitDebugEvent(e),
      persistMarkerToStorage: (m, t, r, signal) => this.persistMarkerToStorage(m, t, r, { abortSignal: signal }),
      persistMarkerToMessage: (m, ml, t, r, signal) => this.persistMarkerToMessage(m, ml, t, r, signal),
      getCompressionStartLevel: rc => this.getCompressionStartLevel(rc),
      resolveModel: (inputTokens, options) => this.resolveReflectionModel(inputTokens, options),
      mastra: config.mastra,
      memory: this.memory,
      hooks: this.hooks,
      trackBackgroundWork: (work, lockKey) => this.trackBackgroundWork(work, lockKey),
    });

    // Validate buffer configuration
    this.validateBufferConfig();

    if (this.scope === 'resource' && !hasWarnedResourceScopeDeprecation) {
      hasWarnedResourceScopeDeprecation = true;
      console.warn(
        "[Mastra] Observational memory `scope: 'resource'` is deprecated and will be removed in a future release " +
          'because it works much worse than thread scope for prompt caching and agent understanding. ' +
          'Remove `scope` to use the default thread scope, and enable `retrieval` for cross-thread recall. ' +
          'See https://mastra.ai/docs/memory/observational-memory#resource-scope-deprecated',
      );
    }

    omDebug(
      `[OM:init] new ObservationalMemory instance created — scope=${this.scope}, messageTokens=${JSON.stringify(this.observationConfig.messageTokens)}, obsAsyncEnabled=${this.buffering.isAsyncObservationEnabled()}, bufferTokens=${this.observationConfig.bufferTokens}, bufferActivation=${this.observationConfig.bufferActivation}, blockAfter=${this.observationConfig.blockAfter}, reflectionTokens=${this.reflectionConfig.observationTokens}, refAsyncEnabled=${this.buffering.isAsyncReflectionEnabled()}, refAsyncActivation=${this.reflectionConfig.bufferActivation}, refBlockAfter=${this.reflectionConfig.blockAfter}`,
    );
  }

  __registerMastra(mastra: Mastra): void {
    this.mastra = mastra;
    this.observer.__registerMastra(mastra);
    this.reflector.__registerMastra(mastra);
  }

  /**
   * Get the current configuration for this OM instance.
   * Used by the server to expose config to the UI when OM is added via processors.
   */
  get config(): {
    scope: 'resource' | 'thread';
    retrieval: boolean;
    observation: {
      messageTokens: number | ThresholdRange;
      previousObserverTokens: number | false | undefined;
      maxRetries: number;
      failurePolicy: 'abort' | 'continue';
    };
    reflection: {
      observationTokens: number | ThresholdRange;
      maxRetries: number;
      failurePolicy: 'abort' | 'continue';
    };
  } {
    return {
      scope: this.scope,
      retrieval: this.retrieval,
      observation: {
        messageTokens: this.observationConfig.messageTokens,
        previousObserverTokens: this.observationConfig.previousObserverTokens,
        maxRetries: this.observationConfig.maxRetries,
        failurePolicy: this.observationConfig.failurePolicy,
      },
      reflection: {
        observationTokens: this.reflectionConfig.observationTokens,
        maxRetries: this.reflectionConfig.maxRetries,
        failurePolicy: this.reflectionConfig.failurePolicy,
      },
    };
  }

  /**
   * Wait for any in-flight async buffering operations for the given thread/resource.
   * Used by server endpoints to block until buffering completes so the UI can get final state.
   */
  async waitForBuffering(
    threadId: string | null | undefined,
    resourceId: string | null | undefined,
    timeoutMs = 30000,
    abortSignal?: AbortSignal,
  ): Promise<void> {
    return BufferingCoordinator.awaitBuffering(threadId, resourceId, this.scope, timeoutMs, abortSignal);
  }

  private getConcreteModel(
    model: ObservationalMemoryModel,
    inputTokens?: number,
  ): Exclude<ObservationalMemoryModel, ModelByInputTokens> {
    if (model instanceof ModelByInputTokens) {
      if (inputTokens === undefined) {
        throw new Error('ModelByInputTokens requires inputTokens for resolution');
      }
      return model.resolve(inputTokens) as Exclude<ObservationalMemoryModel, ModelByInputTokens>;
    }

    return model as Exclude<ObservationalMemoryModel, ModelByInputTokens>;
  }

  private getModelToResolve(
    model: ObservationalMemoryModel,
    inputTokens?: number,
  ): Parameters<typeof resolveModelConfig>[0] {
    const concreteModel = this.getConcreteModel(model, inputTokens);

    if (Array.isArray(concreteModel)) {
      return firstFallbackModel(concreteModel);
    }
    if (typeof concreteModel === 'function') {
      // Wrap to handle functions that may return ModelWithRetries[]
      return async (ctx: any) => {
        const result = await concreteModel(ctx);
        if (Array.isArray(result)) {
          return firstFallbackModel(result) as MastraModelConfig;
        }
        return result as MastraModelConfig;
      };
    }
    return concreteModel;
  }

  private formatModelName(model: TokenCounterModelContext) {
    if (!model.modelId) {
      return '(unknown)';
    }

    return model.provider ? `${model.provider}/${model.modelId}` : model.modelId;
  }

  private async resolveObservationModel(
    inputTokens: number,
    options?: {
      requestContext?: RequestContext;
      mainAgent?: ProcessorContext['agent'];
      currentModel?: ObservationModelContext;
    },
  ): Promise<{
    model: Exclude<ResolvedObservationConfig['model'], ModelByInputTokens | 'auto'>;
    selectedThreshold?: number;
    routingStrategy?: 'model-by-input-tokens';
    routingThresholds?: string;
  }> {
    return this.resolveInvocationModel(this.observationConfig.model, inputTokens, options);
  }

  private async resolveReflectionModel(
    inputTokens: number,
    options?: {
      requestContext?: RequestContext;
      mainAgent?: ProcessorContext['agent'];
      currentModel?: ObservationModelContext;
    },
  ): Promise<{
    model: Exclude<ResolvedReflectionConfig['model'], ModelByInputTokens | 'auto'>;
    selectedThreshold?: number;
    routingStrategy?: 'model-by-input-tokens';
    routingThresholds?: string;
  }> {
    return this.resolveInvocationModel(this.reflectionConfig.model, inputTokens, options);
  }

  private async resolveInvocationModel(
    model: ObservationalMemoryModel,
    inputTokens: number,
    options?: {
      requestContext?: RequestContext;
      mainAgent?: ProcessorContext['agent'];
      currentModel?: ObservationModelContext;
    },
  ): Promise<InvocationModelResolution<ResolvedInvocationModel>> {
    const tiered = this.resolveTieredModel(model, inputTokens);
    const resolved = {
      ...tiered,
      model: (await this.resolveModelFunction(tiered.model, options?.requestContext)) as
        | ResolvedInvocationModel
        | 'auto',
    };
    if (resolved.model !== 'auto') {
      return resolved as InvocationModelResolution<ResolvedInvocationModel>;
    }

    return {
      ...resolved,
      model: await this.resolveAutoModel(options),
    };
  }

  private autoModelOptions(requestContext?: RequestContext) {
    const canUseProvider = this.canUseProvider;
    return {
      autoModels: this.autoModels,
      canUseProvider: canUseProvider
        ? (providerId: string) => canUseProvider(providerId, { requestContext })
        : undefined,
    };
  }

  private async resolveAutoModel(options?: {
    requestContext?: RequestContext;
    mainAgent?: ProcessorContext['agent'];
    currentModel?: ObservationModelContext;
  }): Promise<ResolvedInvocationModel> {
    let mainModel: ResolvedInvocationModel | undefined = options?.currentModel?.model;
    if (!mainModel && options?.mainAgent) {
      mainModel = (await options.mainAgent.getModel({
        requestContext: options.requestContext,
      })) as ResolvedInvocationModel;
    }
    // A router without an id can't be rebuilt from its id alone, so it is kept as is, unless the
    // host resolves picks itself: then its provider and model name are enough to choose a sibling.
    const mainModelId = mainModel
      ? (getModelId(mainModel) ??
        (this.resolveAutoModelHook && typeof mainModel === 'object' && !Array.isArray(mainModel)
          ? getCurrentModel(mainModel as { provider?: string; modelId?: string })
          : undefined))
      : getCurrentModel(options?.currentModel);
    const pick = resolveAutoModelId(mainModelId, this.autoModelOptions(options?.requestContext));

    // No cheaper sibling is known: reuse the main model exactly as configured.
    if (mainModel && (!pick || pick === mainModelId)) {
      return mainModel;
    }
    // Without a main model, the package default (Gemini) is only a safe guess when nothing
    // says Google is unusable; with a credential check it would fail for lack of a key.
    const modelId = pick ?? (this.canUseProvider ? undefined : OBSERVATIONAL_MEMORY_DEFAULTS.observation.model);
    if (!modelId) {
      throw new Error(
        `Observational memory model 'auto' could not determine the main model, and ${OBSERVATIONAL_MEMORY_DEFAULTS.observation.model} has no usable credential. Pass the actor model or choose a concrete memory model.`,
      );
    }
    return this.resolveAutoModelHook
      ? ((await this.resolveAutoModelHook(modelId, {
          requestContext: options?.requestContext,
        })) as ResolvedInvocationModel)
      : modelId;
  }

  private async resolveModelFunction(
    model: WidenedObservationalMemoryModel,
    requestContext?: RequestContext,
  ): Promise<WidenedObservationalMemoryModel> {
    if (typeof model !== 'function') {
      return model;
    }
    return (await model({
      requestContext: requestContext ?? new RequestContext(),
      mastra: this.mastra,
    })) as WidenedObservationalMemoryModel;
  }

  private resolveTieredModel(
    model: ObservationalMemoryModel,
    inputTokens: number,
  ): InvocationModelResolution<ResolvedInvocationModel | 'auto'> {
    if (!(model instanceof ModelByInputTokens)) {
      return { model };
    }

    const thresholds = model.getThresholds();
    const selectedThreshold = thresholds.find(upTo => inputTokens <= upTo) ?? thresholds.at(-1);

    return {
      model: model.resolve(inputTokens) as ResolvedInvocationModel,
      selectedThreshold,
      routingStrategy: 'model-by-input-tokens',
      routingThresholds: thresholds.join(','),
    };
  }

  private async resolveModelRouting(
    modelConfig: ObservationalMemoryModel,
    requestContext?: RequestContext,
  ): Promise<{ model: string; routing?: Array<{ upTo: number; model: string }> }> {
    try {
      const model = (await this.resolveModelFunction(modelConfig, requestContext)) as ObservationalMemoryModel;
      if (model === 'auto') {
        return { model: 'auto' };
      }
      if (model instanceof ModelByInputTokens) {
        const routing = await Promise.all(
          model.getThresholds().map(async upTo => {
            const resolvedModel = model.resolve(upTo) as Exclude<ObservationalMemoryModel, ModelByInputTokens>;
            const resolved = await this.resolveModelContext(resolvedModel, requestContext);

            return {
              upTo,
              model: resolved?.modelId ? this.formatModelName(resolved) : '(unknown)',
            };
          }),
        );

        return {
          model: routing[0]?.model ?? '(unknown)',
          routing,
        };
      }

      const resolved = await this.resolveModelContext(model, requestContext);
      return {
        model: resolved?.modelId ? this.formatModelName(resolved) : '(unknown)',
      };
    } catch (error) {
      omError('[OM] Failed to resolve model config', error);
      return { model: '(unknown)' };
    }
  }

  private async resolveModelContext(
    modelConfig: ObservationalMemoryModel,
    requestContext?: RequestContext,
    inputTokens?: number,
  ): Promise<TokenCounterModelContext | undefined> {
    if (modelConfig === 'auto') {
      return undefined;
    }
    const concreteModel = await this.resolveModelFunction(
      this.getConcreteModel(modelConfig, inputTokens),
      requestContext,
    );
    if (concreteModel === 'auto') {
      return undefined;
    }
    const modelToResolve = this.getModelToResolve(concreteModel as ObservationalMemoryModel, inputTokens);
    if (!modelToResolve) {
      return undefined;
    }

    const resolved = await resolveModelConfig(modelToResolve, requestContext, this.mastra);
    return {
      provider: resolved.provider,
      modelId: resolved.modelId,
    };
  }

  /**
   * Get the default compression start level based on model behavior.
   * gemini-2.5-flash is a faithful transcriber that needs explicit pressure to compress effectively.
   */
  async getCompressionStartLevel(requestContext?: RequestContext): Promise<CompressionLevel> {
    try {
      const reflectionModel = await this.resolveModelFunction(this.reflectionConfig.model, requestContext);
      const modelId =
        reflectionModel === 'auto'
          ? (resolveAutoModelId(undefined, this.autoModelOptions(requestContext)) ?? '')
          : ((await this.resolveModelContext(reflectionModel as ObservationalMemoryModel, requestContext))?.modelId ??
            '');

      // gemini-2.5-flash is conservative about compression - start at level 2
      if (modelId.includes('gemini-2.5-flash')) {
        return 2;
      }

      // Default for all other models
      return 1;
    } catch {
      // Silently fallback to level 1 on error - not worth disrupting the operation
      return 1; // safe default
    }
  }

  /**
   * Get the full config including resolved model names.
   * This is async because it needs to resolve the model configs.
   */
  async getResolvedConfig(requestContext?: RequestContext): Promise<{
    scope: 'resource' | 'thread';
    observation: {
      messageTokens: number | ThresholdRange;
      model: string;
      previousObserverTokens: number | false | undefined;
      maxRetries: number;
      failurePolicy: 'abort' | 'continue';
      routing?: Array<{ upTo: number; model: string }>;
    };
    reflection: {
      observationTokens: number | ThresholdRange;
      model: string;
      maxRetries: number;
      failurePolicy: 'abort' | 'continue';
      routing?: Array<{ upTo: number; model: string }>;
    };
  }> {
    const [observationResolved, reflectionResolved] = await Promise.all([
      this.resolveModelRouting(this.observationConfig.model, requestContext),
      this.resolveModelRouting(this.reflectionConfig.model, requestContext),
    ]);

    return {
      scope: this.scope,
      observation: {
        messageTokens: this.observationConfig.messageTokens,
        model: observationResolved.model,
        previousObserverTokens: this.observationConfig.previousObserverTokens,
        maxRetries: this.observationConfig.maxRetries,
        failurePolicy: this.observationConfig.failurePolicy,
        routing: observationResolved.routing,
      },
      reflection: {
        observationTokens: this.reflectionConfig.observationTokens,
        model: reflectionResolved.model,
        maxRetries: this.reflectionConfig.maxRetries,
        failurePolicy: this.reflectionConfig.failurePolicy,
        routing: reflectionResolved.routing,
      },
    };
  }

  /**
   * Emit a debug event if the callback is configured.
   * @internal Used by observation strategies. Do not call directly.
   */
  emitDebugEvent(event: ObservationDebugEvent): void {
    if (this.onDebugEvent) {
      this.onDebugEvent(event);
    }
  }

  /**
   * Validate buffer configuration on first use.
   * Ensures bufferTokens is less than the threshold and bufferActivation is valid.
   */
  private validateBufferConfig(): void {
    for (const [path, value] of [
      ['observation.maxRetries', this.observationConfig.maxRetries],
      ['reflection.maxRetries', this.reflectionConfig.maxRetries],
    ] as const) {
      if (!Number.isSafeInteger(value) || value < 0) {
        throw new Error(`${path} must be a finite non-negative integer, got ${value}`);
      }
    }
    // Async buffering is not yet supported with resource scope
    const hasAsyncBuffering =
      this.observationConfig.bufferTokens !== undefined ||
      this.observationConfig.bufferActivation !== undefined ||
      this.reflectionConfig.bufferActivation !== undefined;
    if (hasAsyncBuffering && this.scope === 'resource') {
      throw new Error(
        `Async buffering is not yet supported with scope: 'resource'. ` +
          `Use scope: 'thread', or set observation: { bufferTokens: false } to disable async buffering.`,
      );
    }

    // Validate observation bufferTokens
    const observationThreshold = getMaxThreshold(this.observationConfig.messageTokens);
    if (this.observationConfig.bufferTokens !== undefined) {
      if (this.observationConfig.bufferTokens <= 0) {
        throw new Error(`observation.bufferTokens must be > 0, got ${this.observationConfig.bufferTokens}`);
      }
      if (this.observationConfig.bufferTokens >= observationThreshold) {
        if (observationThreshold < 2) {
          throw new Error(
            `observation.messageTokens must be at least 2 when async buffering is enabled, got ${observationThreshold}. ` +
              `Set observation: { bufferTokens: false } to use a smaller messageTokens.`,
          );
        }
        throw new Error(
          `observation.bufferTokens (${this.observationConfig.bufferTokens}) must be less than messageTokens (${observationThreshold})`,
        );
      }
    }

    // Validate observation bufferActivation: (0, 1] for ratio, or >= 1000 for absolute retention tokens
    if (this.observationConfig.bufferActivation !== undefined) {
      if (this.observationConfig.bufferActivation <= 0) {
        throw new Error(`observation.bufferActivation must be > 0, got ${this.observationConfig.bufferActivation}`);
      }
      if (this.observationConfig.bufferActivation > 1 && this.observationConfig.bufferActivation < 1000) {
        throw new Error(
          `observation.bufferActivation must be <= 1 (ratio) or >= 1000 (absolute token retention), got ${this.observationConfig.bufferActivation}`,
        );
      }
      if (
        this.observationConfig.bufferActivation >= 1000 &&
        this.observationConfig.bufferActivation >= observationThreshold
      ) {
        throw new Error(
          `observation.bufferActivation as absolute retention (${this.observationConfig.bufferActivation}) must be less than messageTokens (${observationThreshold})`,
        );
      }
    }

    // Validate observation blockAfter
    if (this.observationConfig.blockAfter !== undefined) {
      if (this.observationConfig.blockAfter < observationThreshold) {
        throw new Error(
          `observation.blockAfter (${this.observationConfig.blockAfter}) must be >= messageTokens (${observationThreshold})`,
        );
      }
      if (!this.observationConfig.bufferTokens) {
        throw new Error(
          `observation.blockAfter requires observation.bufferTokens to be set (blockAfter only applies when async buffering is enabled)`,
        );
      }
    }

    // Validate observer context optimization options
    if (
      this.observationConfig.previousObserverTokens !== undefined &&
      this.observationConfig.previousObserverTokens !== false
    ) {
      if (
        !Number.isFinite(this.observationConfig.previousObserverTokens) ||
        this.observationConfig.previousObserverTokens < 0
      ) {
        throw new Error(
          `observation.previousObserverTokens must be false or a finite number >= 0, got ${this.observationConfig.previousObserverTokens}`,
        );
      }
    }

    // Validate reflection bufferActivation (0-1 float range)
    if (this.reflectionConfig.bufferActivation !== undefined) {
      if (this.reflectionConfig.bufferActivation <= 0 || this.reflectionConfig.bufferActivation > 1) {
        throw new Error(
          `reflection.bufferActivation must be in range (0, 1], got ${this.reflectionConfig.bufferActivation}`,
        );
      }
    }

    // Validate reflection blockAfter
    if (this.reflectionConfig.blockAfter !== undefined) {
      const reflectionThreshold = getMaxThreshold(this.reflectionConfig.observationTokens);
      if (this.reflectionConfig.blockAfter < reflectionThreshold) {
        throw new Error(
          `reflection.blockAfter (${this.reflectionConfig.blockAfter}) must be >= reflection.observationTokens (${reflectionThreshold})`,
        );
      }
      if (!this.reflectionConfig.bufferActivation) {
        throw new Error(
          `reflection.blockAfter requires reflection.bufferActivation to be set (blockAfter only applies when async reflection is enabled)`,
        );
      }
    }
  }

  /**
   * Resolve the effective messageTokens for a record.
   * Only explicit per-record overrides (stored under `_overrides`) win;
   * the initial config snapshot written by getOrCreateRecord() is ignored
   * so that later instance-level changes still take effect.
   *
   * Overrides that fall below the instance-level buffering floor
   * (bufferTokens / absolute bufferActivation) are clamped to the
   * instance threshold to preserve buffering invariants.
   */
  private getEffectiveMessageTokens(record: ObservationalMemoryRecord): number | ThresholdRange {
    const overrides = (record.config as { _overrides?: { observation?: { messageTokens?: number | ThresholdRange } } })
      ?._overrides;
    const recordTokens = overrides?.observation?.messageTokens;
    if (recordTokens) {
      const maxOverride = getMaxThreshold(recordTokens);

      // Clamp: override must not violate instance-level buffering invariants
      const bufferTokens = this.observationConfig.bufferTokens;
      if (bufferTokens && maxOverride <= bufferTokens) {
        return this.observationConfig.messageTokens;
      }
      const bufferActivation = this.observationConfig.bufferActivation;
      if (bufferActivation && bufferActivation >= 1000 && maxOverride <= bufferActivation) {
        return this.observationConfig.messageTokens;
      }

      return recordTokens;
    }
    return this.observationConfig.messageTokens;
  }

  /**
   * Resolve the observation blockAfter for a record. A multiplier scales the record's
   * effective messageTokens (per-record overrides included); an absolute value is used as-is.
   */
  private getEffectiveObservationBlockAfter(record: ObservationalMemoryRecord): number | undefined {
    return resolveBlockAfter(this.observationBlockAfterSetting, this.getEffectiveMessageTokens(record));
  }

  /**
   * Token budget for the first read of a never-observed history. It covers the largest amount
   * of unobserved history any observe/buffer decision distinguishes (blockAfter when async
   * buffering is on, else the threshold), so the decisions match a full read.
   * @internal
   */
  getHistoryWindowTokens(record: ObservationalMemoryRecord): number {
    return Math.max(
      getMaxThreshold(this.getEffectiveMessageTokens(record)),
      this.getEffectiveObservationBlockAfter(record) ?? 0,
    );
  }

  /**
   * Resolve the effective reflection observationTokens for a record.
   * Only explicit per-record overrides (stored under `_overrides`) win;
   * the initial config snapshot is ignored so instance-level changes
   * still take effect for existing records.
   */
  private getEffectiveReflectionTokens(record: ObservationalMemoryRecord): number | ThresholdRange {
    const overrides = (
      record.config as { _overrides?: { reflection?: { observationTokens?: number | ThresholdRange } } }
    )?._overrides;
    const recordTokens = overrides?.reflection?.observationTokens;
    if (recordTokens) {
      return recordTokens;
    }
    return this.reflectionConfig.observationTokens;
  }

  /**
   * Check whether the unobserved message tokens meet the observation threshold.
   */
  private meetsObservationThreshold(opts: {
    record: ObservationalMemoryRecord;
    unobservedTokens: number;
    extraTokens?: number;
  }): boolean {
    const { record, unobservedTokens, extraTokens = 0 } = opts;
    const pendingTokens = (record.pendingMessageTokens ?? 0) + unobservedTokens + extraTokens;
    const currentObservationTokens = record.observationTokenCount ?? 0;
    const threshold = calculateDynamicThreshold(this.getEffectiveMessageTokens(record), currentObservationTokens);
    return pendingTokens >= threshold;
  }

  /**
   * Get thread/resource IDs for storage lookup
   */
  private async getStorageIds(
    threadId: string,
    resourceId?: string,
  ): Promise<{ threadId: string | null; resourceId: string }> {
    const resolvedResourceId = resourceId ?? threadId;
    if (this.scope === 'resource') {
      const thread = threadId ? await this.storage.getThreadById({ threadId }) : null;
      const branch = thread ? parseThreadBranchMetadata(thread) : null;
      if (branch?.state === 'pending') {
        throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
      }
      if (branch) {
        if (branch.observationalMemoryThreadId !== threadId) {
          throw createThreadBranchError(
            'BRANCH_LINEAGE_CORRUPT',
            'Stored thread branch lineage contains an invalid Observational Memory locator.',
          );
        }
        return { threadId, resourceId: resolvedResourceId };
      }
      return { threadId: null, resourceId: resolvedResourceId };
    }
    if (!threadId) {
      throw new Error(
        `ObservationalMemory (scope: 'thread') requires a threadId, but received an empty value. ` +
          `This is a bug — getThreadContext should have caught this earlier.`,
      );
    }
    return { threadId, resourceId: resolvedResourceId };
  }

  /**
   * Get or create the observational memory record.
   * Returns the existing record if one exists, otherwise initializes a new one.
   */
  async getOrCreateRecord(threadId: string, resourceId?: string): Promise<ObservationalMemoryRecord> {
    const ids = await this.getStorageIds(threadId, resourceId);
    // Storage adapters identify thread-scoped records by threadId alone and
    // resource-scoped records by resourceId alone. The single-flight key must
    // mirror that identity so optional resourceId differences cannot split a
    // thread-scoped initialization into separate operations.
    const initializationKey = ids.threadId === null ? `resource:${ids.resourceId}` : `thread:${ids.threadId}`;
    const pendingInitialization = this.recordInitializations.get(initializationKey);
    if (pendingInitialization) {
      return pendingInitialization;
    }

    // Defer the storage read to the next microtask so the complete operation is
    // registered before any adapter code runs. This prevents an already-started
    // read from returning a stale null after another caller has finished inserting.
    const initialization = Promise.resolve().then(async () => {
      const record = await this.storage.getObservationalMemory(ids.threadId, ids.resourceId);
      if (record) {
        return record;
      }

      // Capture the timezone used for Observer date formatting
      const observedTimezone = Intl.DateTimeFormat().resolvedOptions().timeZone;

      // Processors are runtime objects: keep them out of the stored snapshot so
      // records stay cloneable (copyThread/cloneThread use structuredClone).
      const { inputProcessors: _observationProcessors, ...observation } = this.observationConfig;
      const { inputProcessors: _reflectionProcessors, ...reflection } = this.reflectionConfig;

      return this.storage.initializeObservationalMemory({
        threadId: ids.threadId,
        resourceId: ids.resourceId,
        scope: this.scope,
        config: {
          observation,
          reflection,
          scope: this.scope,
        },
        observedTimezone,
      });
    });
    this.recordInitializations.set(initializationKey, initialization);

    try {
      return await initialization;
    } finally {
      if (this.recordInitializations.get(initializationKey) === initialization) {
        this.recordInitializations.delete(initializationKey);
      }
    }
  }

  // ════════════════════════════════════════════════════════════════════════════
  // DATA-OM-OBSERVATION PART HELPERS (Start/End/Failed markers)
  // These helpers manage the observation boundary markers within messages.
  //
  // Flow:
  // 1. Before observation: [...messageParts]
  // 2. Insert start: [...messageParts, start] → stream to UI (loading state)
  // 3. After success: [...messageParts, start, end] → stream to UI (complete)
  // 4. After failure: [...messageParts, start, failed]
  //
  // For filtering, we look for the last completed observation (start + end pair).
  // A start without end means observation is in progress.
  // ════════════════════════════════════════════════════════════════════════════

  /**
   * Get current config snapshot for observation markers.
   */
  private getObservationMarkerConfig(): ObservationMarkerConfig {
    return {
      messageTokens: getMaxThreshold(this.observationConfig.messageTokens),
      observationTokens: getMaxThreshold(this.reflectionConfig.observationTokens),
      scope: this.scope,
      activateAfterIdle: getMarkerActivationTTL(this.observationConfig.activateAfterIdle),
    };
  }

  /**
   * Persist a data-om-* marker part on the message that owns the operation in
   * messageList and save it to the DB. Observation markers belong to the latest
   * assistant message; reflection markers belong to the current user input.
   * @internal Used by ReflectorRunner. Do not call directly.
   */
  async persistMarkerToMessage(
    marker: { type: string; data: unknown },
    messageList: MessageList | undefined,
    threadId: string,
    resourceId?: string,
    abortSignal?: AbortSignal,
  ): Promise<boolean> {
    if (abortSignal?.aborted) return false;
    if (!messageList) return false;
    const allMsgs = messageList.get.all.db();
    const markerData = marker.data as { cycleId?: string; operationType?: string } | undefined;
    const targetRole = markerData?.operationType === 'reflection' ? 'user' : 'assistant';
    for (let i = allMsgs.length - 1; i >= 0; i--) {
      const msg = allMsgs[i];
      if (msg?.role === targetRole && msg.content?.parts && Array.isArray(msg.content.parts)) {
        // Only push if the marker isn't already in the parts array.
        // writer.custom() adds the marker to the stream, and the AI SDK may have
        // already appended it to the message's parts before this runs.
        const alreadyPresent =
          markerData?.cycleId &&
          msg.content.parts.some((p: any) => p?.type === marker.type && p?.data?.cycleId === markerData.cycleId);
        if (!alreadyPresent) {
          msg.content.parts.push(marker as any);
        }
        // Upsert the modified message to DB so the marker part is persisted.
        // On failure, return false so the caller can fall back to storage.
        try {
          await this.messageHistory.persistMessages({
            messages: [msg],
            threadId,
            resourceId,
          });
        } catch (e) {
          omDebug(`[OM:persistMarker] failed to save marker to DB: ${e}`);
          return false;
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Persist a marker to the message that owns the operation in storage.
   * Observation markers belong to the latest assistant message. Reflection runs
   * before the current assistant reply exists, so its failure marker belongs to
   * the latest user input that triggered it.
   * @internal Used by observation strategies and the reflector. Do not call directly.
   */
  async persistMarkerToStorage(
    marker: { type: string; data: unknown },
    threadId: string,
    resourceId?: string,
    opts?: {
      notAfter?: Date;
      /**
       * Messages the operation covers. The marker goes on the newest of these with the target
       * role when it is stored. Buffering seals that message, so the agent streams on into a
       * continuation stamped 1ms after it, which a time cutoff alone cannot tell apart from it.
       */
      preferMessages?: MastraDBMessage[];
      abortSignal?: AbortSignal;
    },
  ): Promise<void> {
    try {
      const markerData = marker.data as { cycleId?: string; operationType?: string } | undefined;
      const targetRole = markerData?.operationType === 'reflection' ? 'user' : 'assistant';
      const preferred = [...(opts?.preferMessages ?? [])]
        .reverse()
        .find(m => m.role === targetRole && (!m.threadId || m.threadId === threadId));
      const preferredStored = preferred
        ? (await this.storage.listMessagesById({ messageIds: [preferred.id] })).messages
        : [];
      const result = preferredStored.length
        ? { messages: preferredStored }
        : await this.storage.listMessages({
            threadId,
            perPage: 20,
            orderBy: { field: 'createdAt', direction: 'DESC' },
            ...(opts?.notAfter ? { filter: { dateRange: { end: opts.notAfter } } } : {}),
          });
      if (opts?.abortSignal?.aborted) return;
      const messages = result?.messages ?? [];
      for (const msg of messages) {
        if (msg?.role === targetRole && msg.content?.parts && Array.isArray(msg.content.parts)) {
          const alreadyPresent =
            markerData?.cycleId &&
            msg.content.parts.some((p: any) => p?.type === marker.type && p?.data?.cycleId === markerData.cycleId);
          if (!alreadyPresent) {
            msg.content.parts.push(marker as any);
          }
          await this.messageHistory.persistMessages({
            messages: [msg],
            threadId,
            resourceId,
          });
          return;
        }
      }
    } catch (e) {
      omDebug(`[OM:persistMarkerToStorage] failed to save marker to DB: ${e}`);
    }
  }

  /**
   * Find the last completed observation boundary in a message's parts.
   * A completed observation is a start marker followed by an end marker.
   *
   * Returns the index of the END marker (which is the observation boundary),
   * or -1 if no completed observation is found.
   */

  /**
   * Check if a message has an in-progress observation (start without end).
   */
  private hasInProgressObservation(message: MastraDBMessage): boolean {
    const parts = message.content?.parts;
    if (!parts || !Array.isArray(parts)) return false;

    let lastStartIndex = -1;
    let lastEndOrFailedIndex = -1;

    for (let i = parts.length - 1; i >= 0; i--) {
      const part = parts[i] as { type?: string };
      if (part?.type === 'data-om-observation-start' && lastStartIndex === -1) {
        lastStartIndex = i;
      }
      if (
        (part?.type === 'data-om-observation-end' || part?.type === 'data-om-observation-failed') &&
        lastEndOrFailedIndex === -1
      ) {
        lastEndOrFailedIndex = i;
      }
    }

    // In progress if we have a start that comes after any end/failed
    return lastStartIndex !== -1 && lastStartIndex > lastEndOrFailedIndex;
  }

  /**
   * Seal messages to prevent new parts from being merged into them.
   * This is used when starting buffering to capture the current content state.
   *
   * Sealing works by:
   * 1. Setting `message.content.metadata.mastra.sealed = true` (message-level flag)
   * 2. Adding `metadata.mastra.sealedAt` to the last part (boundary marker)
   *
   * When MessageList.add() receives a message with the same ID as a sealed message,
   * it creates a new message with only the parts beyond the seal boundary.
   *
   * The messages are mutated in place - since they're references to the same objects
   * in the MessageList, the seal will be recognized immediately.
   *
   * @param messages - Messages to seal (mutated in place)
   */
  /** @internal Used by ObservationStep. */
  sealMessagesForBuffering(messages: MastraDBMessage[]): void {
    const sealedAt = Date.now();

    for (const msg of messages) {
      if (!msg.content?.parts?.length) continue;

      // Set message-level sealed flag
      if (!msg.content.metadata) {
        msg.content.metadata = {};
      }
      const metadata = msg.content.metadata as { mastra?: { sealed?: boolean } };
      if (!metadata.mastra) {
        metadata.mastra = {};
      }
      metadata.mastra.sealed = true;

      // Add sealedAt to the last part
      const lastPart = msg.content.parts[msg.content.parts.length - 1] as {
        metadata?: { mastra?: { sealedAt?: number } };
      };
      if (!lastPart.metadata) {
        lastPart.metadata = {};
      }
      if (!lastPart.metadata.mastra) {
        lastPart.metadata.mastra = {};
      }
      lastPart.metadata.mastra.sealedAt = sealedAt;
    }
  }

  /**
   * @internal Persist the message-level seal flag on a stored message, so a later recovery
   * still sees it was observed after a reflection drops its id.
   */
  async persistMessageSeal(message: MastraDBMessage): Promise<void> {
    // Seal the stored copy, not the in-memory one, so parts the list hasn't loaded aren't overwritten.
    const [stored] = (await this.storage.listMessagesById({ messageIds: [message.id] })).messages;
    if (!stored) return;
    const metadata = stored.content.metadata ?? {};
    const mastra = (metadata as { mastra?: Record<string, unknown> }).mastra;
    await this.storage.updateMessages({
      messages: [
        {
          id: stored.id,
          content: { ...stored.content, metadata: { ...metadata, mastra: { ...mastra, sealed: true } } },
        },
      ],
    });
  }

  /**
   * Insert an observation marker into a message.
   * The marker is appended directly to the message's parts array (mutating in place).
   * Also persists the change to storage so markers survive page refresh.
   *
   * For end/failed markers, the message is also "sealed" to prevent future content
   * from being merged into it. This ensures observation markers are preserved.
   */
  /**
   * Insert an observation marker into a message.
   * For start markers, this pushes the part directly.
   * For end/failed markers, this should be called AFTER writer.custom() has added the part,
   * so we just find the part and add sealing metadata.
   */

  /**
   * Create a virtual message containing only the unobserved parts.
   * This is used for token counting and observation.
   */
  private createUnobservedMessage(message: MastraDBMessage): MastraDBMessage | null {
    const unobservedParts = getUnobservedParts(message);
    // OM lifecycle markers written after the boundary (e.g. a later buffering cycle's markers) are not content.
    if (unobservedParts.every(part => (part as { type?: string })?.type?.startsWith('data-om-'))) return null;

    return {
      ...message,
      content: {
        ...message.content,
        parts: unobservedParts,
      },
    };
  }

  /**
   * The thread cursor, only when it is needed to tell these messages apart: a message shares the boundary
   * millisecond and the record does not list it as observed. The thread is read only when the cursor this
   * instance last saw for that boundary does not name the message either.
   * @internal
   */
  async getBoundaryCursor(
    record: ObservationalMemoryRecord,
    messages: MastraDBMessage[],
  ): Promise<ObservedMessageCursor | undefined> {
    if (!record.lastObservedAt) return undefined;
    const boundary = new Date(record.lastObservedAt).toISOString();
    const observedIds = new Set([...getListedMessageIds(record), ...getDurableObservedMessageIds(record)]);
    const unlisted = messages.filter(
      msg => msg.createdAt && new Date(msg.createdAt).toISOString() === boundary && !observedIds.has(msg.id),
    );
    if (unlisted.length === 0) return undefined;

    const listed = [...observedIds];
    const listedCursor = listed.length > 0 ? { createdAt: boundary, id: listed[0]!, ids: listed } : undefined;
    // A resource record has no thread to hold a position, and is never activated from a buffer.
    if (!record.threadId) return listedCursor;

    const seen = this.boundaryCursors.get(record.threadId);
    if (
      seen?.recordId === record.id &&
      seen.cursor.createdAt === boundary &&
      unlisted.every(msg => isMessageAtOrBeforeCursor(msg, seen.cursor))
    ) {
      return seen.cursor;
    }
    const thread = await this.storage.getThreadById({ threadId: record.threadId });
    const cursor = getThreadOMMetadata(thread?.metadata)?.lastObservedMessageCursor;
    if (!cursor) return listedCursor;
    this.rememberBoundaryCursor(record, cursor);
    return cursor;
  }

  private rememberBoundaryCursor(record: ObservationalMemoryRecord, cursor: ObservedMessageCursor): void {
    if (!record.threadId) return;
    this.boundaryCursors.delete(record.threadId);
    this.boundaryCursors.set(record.threadId, { recordId: record.id, cursor });
    if (this.boundaryCursors.size > MAX_REMEMBERED_CURSORS) {
      this.boundaryCursors.delete(this.boundaryCursors.keys().next().value!);
    }
  }

  /** The cursor for a record whose newest observations came from these activated chunks. */
  private getActivatedCursor(
    chunks: BufferedObservationChunk[],
    record: ObservationalMemoryRecord | null,
  ): ObservedMessageCursor | undefined {
    if (!record?.lastObservedAt) return undefined;
    const createdAt = new Date(record.lastObservedAt).toISOString();
    // A chunk does not say which of its messages is the newest, so all of them are named.
    const ids = chunks
      .filter(chunk => new Date(chunk.lastObservedAt).toISOString() === createdAt)
      .flatMap(chunk => chunk.messageIds);
    return ids.length > 0 ? { createdAt, id: ids[ids.length - 1]!, ids } : undefined;
  }

  /**
   * Get unobserved messages with part-level filtering.
   *
   * This method uses data-om-observation-end markers to filter at the part level:
   * 1. For messages WITH a completed observation: only return parts AFTER the end marker
   * 2. For messages WITHOUT completed observation: check timestamp against lastObservedAt
   *
   * This handles the case where a single message accumulates many parts
   * (like tool calls) during an agentic loop - we only observe the new parts.
   */
  /** @internal Used by ObservationStep. */
  getUnobservedMessages(
    allMessages: MastraDBMessage[],
    record: ObservationalMemoryRecord,
    opts?: { excludeBuffered?: boolean; fallbackCursor?: { createdAt: string; id: string } },
  ): MastraDBMessage[] {
    const lastObservedAt = record.lastObservedAt;
    // Safeguard: track message IDs that were already observed to prevent re-observation
    // This handles edge cases like process restarts where lastObservedAt might not capture all messages
    const listedIds = new Set([...getListedMessageIds(record), ...getDurableObservedMessageIds(record)]);
    const observedMessageIds = new Set(listedIds);

    // Only exclude buffered chunk message IDs when called from the buffering path.
    // The main agent context should still see buffered messages until activation.
    if (opts?.excludeBuffered) {
      const bufferedChunks = getBufferedChunks(record);
      for (const chunk of bufferedChunks) {
        if (Array.isArray(chunk.messageIds)) {
          for (const id of chunk.messageIds) {
            observedMessageIds.add(id);
          }
        }
      }
    }

    // The boundary is the time of an observed message. Another message in that millisecond is unobserved
    // only when something names the observed one: the cursor, or an id the record lists. Without either
    // (an activation adds no ids to the record, and its cursor may not be saved or passed), the message
    // at the boundary is the observed one.
    const cursor = opts?.fallbackCursor;
    const boundary = lastObservedAt ? new Date(lastObservedAt).toISOString() : undefined;
    const cursorCoversBoundary = cursor !== undefined && boundary !== undefined && cursor.createdAt >= boundary;
    const listsBoundaryMessage = allMessages.some(
      msg => listedIds.has(msg.id) && msg.createdAt && new Date(msg.createdAt).toISOString() === boundary,
    );

    const result: MastraDBMessage[] = [];

    for (const msg of allMessages) {
      if (msg.role === 'system' || isWorkingMemoryStateSignal(msg)) {
        continue;
      }

      // First check: skip if this message ID was already observed (safeguard against re-observation)
      if (observedMessageIds?.has(msg.id)) {
        continue;
      }

      const coversEqualTimestamps = cursorCoversBoundary
        ? !isMessageAtOrBeforeCursor(msg, cursor!)
        : listsBoundaryMessage;

      // Check if this message has a completed observation
      const endMarkerIndex = findLastCompletedObservationBoundary(msg);
      const inProgress = this.hasInProgressObservation(msg);

      if (inProgress) {
        // Include the full message for in-progress observations
        // The Observer is currently working on this
        result.push(msg);
      } else if (endMarkerIndex !== -1) {
        // Message has a completed observation - only include parts after it
        const virtualMsg = this.createUnobservedMessage(msg);
        if (virtualMsg) {
          result.push(virtualMsg);
        } else {
        }
      } else {
        // No observation markers - fall back to timestamp-based filtering
        if (!msg.createdAt || !lastObservedAt) {
          // Messages without timestamps are always included
          // Also include messages when there's no lastObservedAt timestamp
          result.push(msg);
        } else {
          const msgDate = new Date(msg.createdAt);
          if (coversEqualTimestamps ? msgDate >= lastObservedAt : msgDate > lastObservedAt) {
            result.push(msg);
          } else {
          }
        }
      }
    }

    return result;
  }

  /**
   * Prepare optimized observer context by applying truncation and buffered-reflection inclusion.
   *
   * Returns the (possibly optimized) observations string to pass as "Previous Observations"
   * to the observer prompt. When no optimization options are set, returns the input unchanged.
   */
  prepareObserverContext(
    existingObservations: string | undefined,
    record?: ObservationalMemoryRecord | null,
  ): { context: string | undefined; wasTruncated: boolean } {
    const { previousObserverTokens } = this.observationConfig;
    const tokenBudget =
      previousObserverTokens === undefined || previousObserverTokens === false ? undefined : previousObserverTokens;

    // Fast path: no optimization configured — preserve legacy behavior
    if (tokenBudget === undefined) {
      return { context: existingObservations, wasTruncated: false };
    }

    // When previousObserverTokens is enabled, also use buffered reflections
    const bufferedReflection =
      record?.bufferedReflection && record?.reflectedObservationLineCount ? record.bufferedReflection : undefined;

    if (!existingObservations) {
      return { context: bufferedReflection, wasTruncated: false };
    }

    // 1. Replace reflected observation lines with the buffered reflection summary.
    //    reflectedObservationLineCount tracks how many of the oldest lines
    //    were already summarized by the reflection — swap those out.
    let observations = existingObservations;
    if (bufferedReflection && record?.reflectedObservationLineCount) {
      const allLines = observations.split('\n');
      const unreflectedLines = allLines.slice(record.reflectedObservationLineCount);
      const unreflectedContent = unreflectedLines.join('\n').trim();
      observations = unreflectedContent ? `${bufferedReflection}\n\n${unreflectedContent}` : bufferedReflection;
    }

    // 2. Truncate the assembled result to fit within budget
    let wasTruncated = false;
    if (tokenBudget !== undefined) {
      if (tokenBudget === 0) {
        return { context: '', wasTruncated: true };
      }

      const currentTokens = this.tokenCounter.countObservations(observations);
      if (currentTokens > tokenBudget) {
        observations = this.truncateObservationsToTokenBudget(observations, tokenBudget);
        wasTruncated = true;
      }
    }

    return { context: observations, wasTruncated };
  }

  /**
   * Truncate observations to fit within a token budget.
   *
   * Strategy:
   * 1. Keep a raw tail of recent observations (end of block).
   * 2. Add a truncation marker: [X observations truncated here], placed at the hidden gap.
   * 3. Try to preserve important observations (🔴) from older context, newest-first.
   * 4. Enforce that at least 50% of kept observations remain raw tail observations.
   */
  private truncateObservationsToTokenBudget(observations: string, budget: number): string {
    if (budget === 0) {
      return '';
    }

    const totalTokens = this.tokenCounter.countObservations(observations);
    if (totalTokens <= budget) {
      return observations;
    }

    const lines = observations.split('\n');
    const totalCount = lines.length;

    // tokenx is lightweight (regex-based), so measure each line directly.
    const lineTokens: number[] = new Array(totalCount);
    const isImportant: boolean[] = new Array(totalCount);
    for (let i = 0; i < totalCount; i++) {
      lineTokens[i] = this.tokenCounter.countString(lines[i]!);
      isImportant[i] = lines[i]!.includes('🔴') || lines[i]!.includes('✅');
    }

    // Precompute suffix sums so tail cost is O(1).
    const suffixTokens: number[] = new Array(totalCount + 1);
    suffixTokens[totalCount] = 0;
    for (let i = totalCount - 1; i >= 0; i--) {
      suffixTokens[i] = suffixTokens[i + 1]! + lineTokens[i]!;
    }

    // Collect important-line indexes from the head region.
    // Built incrementally as tailStart advances.
    const headImportantIndexes: number[] = [];

    const buildCandidateString = (tailStart: number, selectedImportantIndexes: number[]) => {
      const keptIndexes = [
        ...selectedImportantIndexes,
        ...Array.from({ length: totalCount - tailStart }, (_, i) => tailStart + i),
      ].sort((a, b) => a - b);

      if (keptIndexes.length === 0) {
        return `[${totalCount} observations truncated here]`;
      }

      const outputLines: string[] = [];
      let previousKeptIndex = -1;

      for (const keptIndex of keptIndexes) {
        const hiddenCount = keptIndex - previousKeptIndex - 1;
        if (hiddenCount === 1) {
          // Keep the original line — the marker would cost more tokens than the line itself
          outputLines.push(lines[previousKeptIndex + 1]!);
        } else if (hiddenCount > 1) {
          outputLines.push(`[${hiddenCount} observations truncated here]`);
        }
        outputLines.push(lines[keptIndex]!);
        previousKeptIndex = keptIndex;
      }

      const trailingHiddenCount = totalCount - previousKeptIndex - 1;
      if (trailingHiddenCount === 1) {
        outputLines.push(lines[totalCount - 1]!);
      } else if (trailingHiddenCount > 1) {
        outputLines.push(`[${trailingHiddenCount} observations truncated here]`);
      }

      return outputLines.join('\n');
    };

    // Lower-bound cost of kept content (excludes marker lines).
    // Used for fast rejection — the final countObservations call is the real gatekeeper.
    const estimateKeptContentCost = (tailStart: number, selectedImportantIndexes: number[]): number => {
      let cost = suffixTokens[tailStart]!;
      for (const idx of selectedImportantIndexes) {
        cost += lineTokens[idx]!;
      }
      return cost;
    };

    let bestCandidate: string | undefined;
    let bestImportantCount = -1;
    let bestRawTailLength = -1;

    for (let tailStart = 1; tailStart < totalCount; tailStart++) {
      // Incrementally track important lines in the head region.
      if (isImportant[tailStart - 1]) {
        headImportantIndexes.push(tailStart - 1);
      }

      const rawTailLength = totalCount - tailStart;
      const maxImportantByRatio = rawTailLength;
      let importantToKeep = Math.min(headImportantIndexes.length, maxImportantByRatio);

      const getSelectedImportant = (count: number) =>
        count > 0 ? headImportantIndexes.slice(Math.max(0, headImportantIndexes.length - count)) : [];

      // Fast rejection: drop important lines if even the kept content exceeds budget.
      while (
        importantToKeep > 0 &&
        estimateKeptContentCost(tailStart, getSelectedImportant(importantToKeep)) > budget
      ) {
        importantToKeep -= 1;
      }

      if (estimateKeptContentCost(tailStart, getSelectedImportant(importantToKeep)) > budget) {
        continue;
      }

      // Only build + verify when this candidate could beat the current best.
      if (
        importantToKeep > bestImportantCount ||
        (importantToKeep === bestImportantCount && rawTailLength > bestRawTailLength)
      ) {
        const candidate = buildCandidateString(tailStart, getSelectedImportant(importantToKeep));
        if (this.tokenCounter.countObservations(candidate) <= budget) {
          bestCandidate = candidate;
          bestImportantCount = importantToKeep;
          bestRawTailLength = rawTailLength;
        }
      }
    }

    if (!bestCandidate) {
      return `[${totalCount} observations truncated here]`;
    }

    return bestCandidate;
  }

  /**
   * Format observations for injection into context.
   * Applies token optimization before presenting to the Actor.
   *
   * In resource scope mode, filters continuity messages to only show
   * the message for the current thread.
   */
  private formatObservationsForContext(
    observations: string,
    currentTask?: string,
    suggestedResponse?: string,
    extractedValues?: Record<string, unknown>,
    unobservedContextBlocks?: string,
    currentDate?: Date,
    retrieval = false,
    timeZone?: string,
  ): string[] {
    // Optimize observations to save tokens unless retrieval mode needs durable group metadata preserved.
    const optimized = retrieval
      ? (renderObservationGroupsForReflection(observations, { includeReflectionKind: true }) ??
        optimizeObservationsForContext(observations))
      : optimizeObservationsForContext(observations);

    // Relative dates change at record-local midnight; keep them outside the stable observation chunks.
    const dateHints =
      this.liveDateHints && currentDate ? buildObservationDateHints(optimized, currentDate, timeZone) : undefined;
    const stableObservations = currentDate ? addObservationDateGaps(optimized) : optimized;

    const messages = [
      `${getObservationContextPrompt(this.scope)}\n\n${OBSERVATION_CONTEXT_INSTRUCTIONS}${retrieval ? `\n\n${getRetrievalInstructions(this.retrievalScope, this.retrievalInstructions, this.retrievalSearch, this.storage.supportsObservationalMemoryHistorySearch === true)}` : ''}`,
    ];

    // Add unobserved context from other threads (resource scope only)
    if (unobservedContextBlocks) {
      messages.push(
        `The following content is from OTHER conversations different from the current conversation, they're here for reference,  but they're not necessarily your focus:\nSTART_OTHER_CONVERSATIONS_BLOCK\n${unobservedContextBlocks}\nEND_OTHER_CONVERSATIONS_BLOCK`,
      );
    }

    // Each chunk is a closed block of its own, so the log ends on its newest chunk rather than a shared closing
    // tag. An append then only adds messages after it, and a prompt-cache prefix ending there is still valid.
    const observationChunks = this.splitObservationContextChunks(stableObservations);
    for (const chunk of observationChunks) {
      messages.push(`<observations>\n${chunk}\n</observations>`);
    }
    if (observationChunks.length > 0 && dateHints) {
      messages.push(dateHints);
    }

    // Dynamically inject current-task from thread metadata (not stored in observations)
    if (currentTask) {
      messages.push(`<current-task>\n${currentTask}\n</current-task>`);
    }

    if (suggestedResponse) {
      messages.push(`<suggested-response>\n${suggestedResponse}\n</suggested-response>`);
    }

    messages.push(
      ...buildExtractedValueContextSections(
        [...this.observationConfig.extractors, ...this.reflectionConfig.extractors],
        extractedValues,
      ),
    );

    return messages;
  }

  private splitObservationContextChunks(observations: string): string[] {
    const trimmed = observations.trim();
    if (!trimmed) {
      return [];
    }

    return trimmed
      .split(/\n{2,}--- message boundary \(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\) ---\n{2,}/)
      .map(chunk => chunk.trim())
      .filter(Boolean);
  }

  /**
   * Create a message boundary delimiter with an ISO 8601 date.
   * The date should be the lastObservedAt timestamp — the latest message
   * timestamp that was observed to produce the observations following this boundary.
   */
  static createMessageBoundary(date: Date): string {
    return `\n\n--- message boundary (${date.toISOString()}) ---\n\n`;
  }

  /**
   * Get threadId and resourceId from either RequestContext or MessageList
   */
  getThreadContext(
    requestContext: RequestContext | undefined,
    messageList: MessageList,
  ): { threadId: string; resourceId?: string } | null {
    // First try RequestContext (set by Memory)
    const memoryContext = requestContext?.get('MastraMemory') as
      | { thread?: { id: string }; resourceId?: string }
      | undefined;

    if (memoryContext?.thread?.id) {
      return {
        threadId: memoryContext.thread.id,
        resourceId: memoryContext.resourceId,
      };
    }

    // Fallback to MessageList's memoryInfo
    const serialized = messageList.serialize();
    if (serialized.memoryInfo?.threadId) {
      return {
        threadId: serialized.memoryInfo.threadId,
        resourceId: serialized.memoryInfo.resourceId,
      };
    }

    // In thread scope, threadId is required — without it OM would silently
    // fall back to a resource-keyed record which causes deadlocks when
    // multiple threads share the same resourceId.
    if (this.scope === 'thread') {
      throw new MastraError({
        id: 'OBSERVATIONAL_MEMORY_THREAD_ID_REQUIRED',
        domain: ErrorDomain.MASTRA_MEMORY,
        category: ErrorCategory.USER,
        details: { status: 400 },
        text:
          `ObservationalMemory (scope: 'thread') requires a threadId, but none was found in RequestContext or MessageList. ` +
          `Ensure the agent is configured with Memory and a valid threadId is provided.`,
      });
    }

    return null;
  }

  /**
   * Save messages to storage, skipping messages that were already persisted by
   * async buffering. Uses the message-level sealed flag (metadata.mastra.sealed)
   * to detect already-persisted messages, avoiding redundant DB operations.
   *
   * Messages with observation markers are always saved (upserted) even if sealed,
   * because the markers need to be persisted to storage. A stored message in `resaveIds` gained token
   * counts after it was stored, whether or not it is sealed: only those counts are copied onto the stored
   * copy, see {@link persistTokenEstimatesOntoStored}; one with no stored row was deleted during the turn and stays deleted. Ids in `resaveIds` must not be this turn's own
   * input or output, which are saved whole.
   */
  async persistMessages(
    messagesToSave: MastraDBMessage[],
    threadId: string,
    resourceId: string | undefined,
    resaveIds?: ReadonlySet<string>,
    generatedMessageIds: readonly string[] = [],
    /** Parent of the save's `memory: save` span. */
    observabilityContext?: ObservabilityContext,
  ): Promise<void> {
    const filteredMessages: MastraDBMessage[] = [];
    const storedWithNewCounts: MastraDBMessage[] = [];
    for (const msg of messagesToSave) {
      const isSealed = !!(msg.content?.metadata as { mastra?: { sealed?: boolean } })?.mastra?.sealed;
      if (isSealed && findLastCompletedObservationBoundary(msg) === -1 && !resaveIds?.has(msg.id)) continue;
      // Markers are parts that may exist only in this copy, so a message holding a completed boundary is
      // saved whole, counts included. Otherwise a stored message that only gained counts is patched, sealed
      // or not: its stored copy can hold markers written after this copy was loaded.
      if (resaveIds?.has(msg.id) && findLastCompletedObservationBoundary(msg) === -1) {
        storedWithNewCounts.push(msg);
      } else {
        filteredMessages.push(msg);
      }
    }

    if (filteredMessages.length > 0) {
      await this.messageHistory.persistMessages({
        messages: filteredMessages,
        generatedMessageIds,
        threadId,
        resourceId,
        observabilityContext,
      });
    }

    // A missed count write only costs a recount on the next request, so it must never fail the save.
    try {
      await this.persistTokenEstimatesOntoStored(storedWithNewCounts);
    } catch (error) {
      omError('[OM] Failed to save token counts for stored messages', error);
    }
  }

  /**
   * Copy the token counts of `messages` onto their stored copies. A stored copy can hold
   * parts the in-memory one lacks (markers written straight to storage), so it is patched
   * instead of saved whole. Each count goes to the first stored part whose content matches the counted
   * part, so a part that changed in storage keeps no count and is counted again on read.
   */
  private async persistTokenEstimatesOntoStored(messages: MastraDBMessage[]): Promise<void> {
    if (messages.length === 0) return;
    type Part = MastraDBMessage['content']['parts'][number] & { providerMetadata?: Record<string, any> };
    // Everything but the count itself is compared: `providerMetadata.mastra.modelOutput` changes what the model
    // sees, so two parts with the same raw result but different model outputs must not share a count.
    // Counted parts are bucketed by a cheap key (type, tool call id and the full text) so a stored part is
    // deep-compared only with parts that could match. Each bucket is matched first-in first-out from its first
    // unmatched part, and a stored part looks at no more than MAX_WRITEBACK_CANDIDATES counted parts from there: many
    // parts sharing a key would otherwise make the write-back quadratic. A part that finds no match keeps no count and
    // is counted again on read.
    const keyOf = (part: Part): string => {
      const { type, text, toolCallId, toolInvocation } = part as Record<string, any>;
      return `${type}|${toolCallId ?? toolInvocation?.toolCallId ?? ''}|${typeof text === 'string' ? text : ''}`;
    };
    const live = new Map(messages.map(message => [message.id, message]));
    const { messages: stored } = await this.storage.listMessagesById({ messageIds: [...live.keys()] });
    const updates: { id: string; content: MastraDBMessage['content'] }[] = [];
    for (const row of stored) {
      const counted = new Map<string, { parts: { part: Part; taken: boolean }[]; next: number }>();
      let countedParts = 0;
      for (const part of (live.get(row.id)?.content.parts ?? []) as Part[]) {
        if (!part.providerMetadata?.mastra?.tokenEstimate) continue;
        const key = keyOf(part);
        const bucket = counted.get(key);
        const candidate = { part, taken: false };
        if (bucket) bucket.parts.push(candidate);
        else counted.set(key, { parts: [candidate], next: 0 });
        countedParts++;
      }
      if (countedParts === 0) continue;
      let changed = false;
      const parts = (row.content.parts as Part[]).map(part => {
        const bucket = counted.get(keyOf(part));
        if (!bucket) return part;
        while (bucket.next < bucket.parts.length && bucket.parts[bucket.next]!.taken) bucket.next++;
        let match: { part: Part; taken: boolean } | undefined;
        const end = Math.min(bucket.parts.length, bucket.next + MAX_WRITEBACK_CANDIDATES);
        for (let i = bucket.next; i < end; i++) {
          const candidate = bucket.parts[i]!;
          if (!candidate.taken && samePartExceptTokenEstimate(candidate.part, part)) {
            match = candidate;
            break;
          }
        }
        if (!match) return part;
        match.taken = true;
        const tokenEstimate = match.part.providerMetadata?.mastra?.tokenEstimate;
        changed = true;
        const providerMetadata = part.providerMetadata ?? {};
        return {
          ...part,
          providerMetadata: { ...providerMetadata, mastra: { ...providerMetadata.mastra, tokenEstimate } },
        };
      });
      if (changed) updates.push({ id: row.id, content: { ...row.content, parts } as MastraDBMessage['content'] });
    }
    if (updates.length > 0) await this.storage.updateMessages({ messages: updates });
  }

  /**
   * Load messages from storage that haven't been observed yet.
   * Uses cursor-based query with lastObservedAt timestamp for efficiency.
   *
   * A record that has never been observed has no cursor. Instead of reading the whole
   * history, read backwards only until the newest messages reach the observation
   * threshold; older history stays out of OM.
   *
   * Resource scope loads non-branch threads across the resource. A branch participant
   * loads only its reachable path so parent and sibling tails cannot leak into OM.
   */
  private async loadMessagesFromStorage(
    threadId: string,
    resourceId: string | undefined,
    record?: ObservationalMemoryRecord,
    participation?: Awaited<ReturnType<typeof getThreadBranchParticipation>>,
  ): Promise<MastraDBMessage[]> {
    // Reload the cursor timestamp inclusively, then use observed message IDs to remove
    // processed rows. This avoids losing distinct messages with the same timestamp.
    const startDate = record?.lastObservedAt ? new Date(record.lastObservedAt) : undefined;
    const historyWindow =
      record && !startDate
        ? {
            tokenCounter: this.tokenCounter,
            windowTokens: this.getHistoryWindowTokens(record),
            skip: (msg: MastraDBMessage) => msg.role === 'system' || isWorkingMemoryStateSignal(msg),
          }
        : undefined;

    participation ??= await getThreadBranchParticipation(this.storage, threadId);
    let messages: MastraDBMessage[];

    if (participation.participant) {
      if (!this.memory) {
        throw createThreadBranchError(
          'BRANCHING_UNSUPPORTED',
          'Observational Memory requires branch-aware Memory to load shared history.',
        );
      }
      const result = await this.memory.recall({
        threadId,
        resourceId,
        perPage: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
      });
      messages = result.messages;
    } else if (this.scope === 'resource' && resourceId) {
      const hasBranch =
        (await resourceHasBranch(this.storage, resourceId, 'ready')) ||
        (await resourceHasBranch(this.storage, resourceId, 'pending'));
      if (!hasBranch) {
        messages = historyWindow
          ? await readNewestWindow(historyWindow, (page, perPage) =>
              this.storage.listMessagesByResourceId({
                resourceId,
                page,
                perPage,
                includeTotal: false,
                orderBy: { field: 'createdAt', direction: 'DESC' },
              }),
            )
          : (
              await this.storage.listMessagesByResourceId({
                resourceId,
                perPage: false,
                includeTotal: false,
                orderBy: { field: 'createdAt', direction: 'ASC' },
                filter: startDate ? { dateRange: { start: startDate } } : undefined,
              })
            ).messages;
      } else {
        const { threads } = await this.storage.listThreads({ filter: { resourceId } });
        const currentThread = participation.thread;
        const pageThreads =
          currentThread?.resourceId === resourceId && !threads.some(thread => thread.id === currentThread.id)
            ? [...threads, currentThread]
            : threads;
        const safeThreads = pageThreads.filter(thread => !thread.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY]);
        const results = await Promise.all(
          safeThreads.map(thread =>
            historyWindow
              ? readThreadWindow(this.storage, thread.id, resourceId, historyWindow)
              : this.storage
                  .listMessages({
                    threadId: thread.id,
                    resourceId,
                    perPage: false,
                    includeTotal: false,
                    orderBy: { field: 'createdAt', direction: 'ASC' },
                    filter: startDate ? { dateRange: { start: startDate } } : undefined,
                  })
                  .then(result => result.messages),
          ),
        );
        messages = results.flat().sort(compareMessageTuples);
        // Each thread's window fits the budget on its own; keep only the newest messages
        // across all of them.
        if (historyWindow) messages = await trimToNewestWindow(messages, historyWindow);
      }
    } else if (historyWindow) {
      messages = await readThreadWindow(this.storage, threadId, undefined, historyWindow);
    } else {
      const result = await this.storage.listMessages({
        threadId,
        perPage: false,
        includeTotal: false,
        orderBy: { field: 'createdAt', direction: 'ASC' },
        filter: startDate ? { dateRange: { start: startDate } } : undefined,
      });
      messages = result.messages;
    }

    // Exclude working-memory state signals so storage-loaded paths (e.g. observe()
    // without explicit messages, buffering token counts) never re-observe stored
    // working memory (#21961).
    return messages.filter(msg => msg.role !== 'system' && !isWorkingMemoryStateSignal(msg));
  }

  /**
   * Format unobserved messages from other threads as <unobserved-context> blocks.
   * These are injected into the Actor's context so it has awareness of activity
   * in other threads for the same resource.
   */
  private async formatUnobservedContextBlocks(
    messagesByThread: Map<string, MastraDBMessage[]>,
    currentThreadId: string,
    timeZone: string | undefined,
  ): Promise<string> {
    const blocks: string[] = [];

    for (const [threadId, messages] of messagesByThread) {
      // Skip current thread - those go in normal message history
      if (threadId === currentThreadId) continue;

      // Skip if no messages
      if (messages.length === 0) continue;

      // Format messages with timestamps, truncating large parts (e.g. tool results)
      // since this is injected as context for the actor, not sent to the observer
      const formattedMessages = formatMessagesForObserver(messages, {
        maxPartLength: 500,
        timeZone,
        includeReasoning: this.observationConfig.observeReasoning,
      });

      if (formattedMessages) {
        const obscuredId = await this.representThreadIDInContext(threadId);
        blocks.push(`<other-conversation id="${obscuredId}">
${formattedMessages}
</other-conversation>`);
      }
    }

    return blocks.join('\n\n');
  }

  private async representThreadIDInContext(threadId: string): Promise<string> {
    if (this.shouldObscureThreadIds) {
      const hasher = await this.hasher;
      return hasher.h32ToString(threadId);
    }
    return threadId;
  }

  /**
   * Get the maximum createdAt timestamp from a list of messages.
   * Used to set lastObservedAt to the most recent message timestamp instead of current time.
   * This ensures historical data (like LongMemEval fixtures) works correctly.
   */
  private getMaxMessageTimestamp(messages: MastraDBMessage[]): Date {
    let maxTime = 0;
    for (const msg of messages) {
      if (msg.createdAt) {
        const msgTime = new Date(msg.createdAt).getTime();
        if (msgTime > maxTime) {
          maxTime = msgTime;
        }
      }
    }
    // If no valid timestamps found, fall back to current time
    return maxTime > 0 ? new Date(maxTime) : new Date();
  }

  /**
   * Whether a buffered chunk of these messages would be kept. Storage compares times only and
   * refuses a chunk that ends within 1 ms of the last observation, which would waste the Observer
   * call. Those messages stay in context until a newer one joins them or they are observed
   * synchronously.
   */
  private isNewerThanLastObservation(messages: MastraDBMessage[], record: ObservationalMemoryRecord): boolean {
    return (
      !record.lastObservedAt ||
      this.getMaxMessageTimestamp(messages).getTime() > new Date(record.lastObservedAt).getTime() + 1
    );
  }

  /**
   * Wrap observations in a thread attribution tag.
   * Used in resource scope to track which thread observations came from.
   * @internal Used by observation strategies. Do not call directly.
   */
  async wrapWithThreadTag(threadId: string, observations: string, messageRange?: string): Promise<string> {
    // First strip any thread tags the Observer might have added
    const cleanObservations = stripThreadTags(observations);
    const groupedObservations =
      this.retrieval && messageRange ? wrapInObservationGroup(cleanObservations, messageRange) : cleanObservations;
    const obscuredId = await this.representThreadIDInContext(threadId);
    return `<thread id="${obscuredId}">\n${groupedObservations}\n</thread>`;
  }

  /**
   * Append or merge new thread sections.
   * If the new section has the same thread ID and date as an existing section,
   * merge the observations into that section to reduce token usage.
   * Otherwise, append as a new section.
   */
  private replaceOrAppendThreadSection(
    existingObservations: string,
    _threadId: string,
    newThreadSection: string,
    lastObservedAt: Date,
  ): string {
    if (!existingObservations) {
      return newThreadSection;
    }

    // Extract thread ID and date from new section
    const threadIdMatch = newThreadSection.match(/<thread id="([^"]+)">/);
    const dateMatch = newThreadSection.match(/Date:\s*([A-Za-z]+\s+\d+,\s+\d+)/);

    if (!threadIdMatch || !dateMatch) {
      // Can't parse, just append with message boundary for cache stability
      return `${existingObservations}${ObservationalMemory.createMessageBoundary(lastObservedAt)}${newThreadSection}`;
    }

    const newThreadId = threadIdMatch[1]!;
    const newDate = dateMatch[1]!;

    // Look for existing section with same thread ID and date.
    // Use string search instead of regex to avoid polynomial backtracking (CodeQL).
    const threadOpen = `<thread id="${newThreadId}">`;
    const threadClose = '</thread>';
    const startIdx = existingObservations.indexOf(threadOpen);
    let existingSection: string | null = null;
    let existingSectionStart = -1;
    let existingSectionEnd = -1;

    if (startIdx !== -1) {
      const closeIdx = existingObservations.indexOf(threadClose, startIdx);
      if (closeIdx !== -1) {
        existingSectionEnd = closeIdx + threadClose.length;
        existingSectionStart = startIdx;
        const section = existingObservations.slice(startIdx, existingSectionEnd);
        // Verify this section contains the matching date
        if (section.includes(`Date: ${newDate}`) || section.includes(`Date:${newDate}`)) {
          existingSection = section;
        }
      }
    }

    if (existingSection) {
      // Found existing section with same thread ID and date - merge observations
      // Extract observations from new section: everything after the Date: line, before </thread>
      const dateLineEnd = newThreadSection.indexOf('\n', newThreadSection.indexOf('Date:'));
      const newCloseIdx = newThreadSection.lastIndexOf(threadClose);
      if (dateLineEnd !== -1 && newCloseIdx !== -1) {
        const newObsContent = newThreadSection.slice(dateLineEnd + 1, newCloseIdx).trim();
        if (newObsContent) {
          // Insert new observations at the end of the existing section (before </thread>)
          const withoutClose = existingSection.slice(0, existingSection.length - threadClose.length).trimEnd();
          const merged = `${withoutClose}\n${newObsContent}\n${threadClose}`;
          return (
            existingObservations.slice(0, existingSectionStart) +
            merged +
            existingObservations.slice(existingSectionEnd)
          );
        }
      }
    }

    // No existing section with same thread ID and date - append with message boundary for cache stability
    return `${existingObservations}${ObservationalMemory.createMessageBoundary(lastObservedAt)}${newThreadSection}`;
  }

  /**
   * @internal Used by observation strategies. Do not call directly.
   */
  wrapObservations(
    rawObservations: string,
    existingObservations: string,
    threadId: string,
    lastObservedAt?: Date,
    messageRange?: string,
  ): Promise<string> | string {
    if (this.scope === 'resource') {
      return (async () => {
        const threadSection = await this.wrapWithThreadTag(threadId, rawObservations, messageRange);
        return this.replaceOrAppendThreadSection(
          existingObservations,
          threadId,
          threadSection,
          lastObservedAt ?? new Date(),
        );
      })();
    }
    const grouped =
      this.retrieval && messageRange ? wrapInObservationGroup(rawObservations, messageRange) : rawObservations;
    return existingObservations ? `${existingObservations}\n\n${grouped}` : grouped;
  }

  // ────────────────────────────────────────────────────────────────────────
  // Observation methods
  // ────────────────────────────────────────────────────────────────────────

  /**
   * Start an async background observation that stores results to bufferedObservations.
   * This is a fire-and-forget operation that runs in the background.
   * The results will be swapped to active when the main threshold is reached.
   *
   * If another buffering operation is already in progress for this scope, this will
   * wait for it to complete before starting a new one (mutex behavior).
   *
   * @param record - Current OM record
   * @param threadId - Thread ID
   * @param unobservedMessages - All unobserved messages (will be filtered for already-buffered)
   * @param lockKey - Lock key for this scope
   * @param writer - Optional stream writer for emitting buffering markers
   */
  private async startAsyncBufferedObservation(
    record: ObservationalMemoryRecord,
    threadId: string,
    unobservedMessages: MastraDBMessage[],
    lockKey: string,
    writer?: ProcessorStreamWriter,
    contextWindowTokens?: number,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
  ): Promise<{ op: Promise<unknown> }> {
    const bufferKey = this.buffering.getObservationBufferKey(lockKey);

    // Update the last buffered boundary (in-memory for current instance).
    // Use contextWindowTokens (all messages in context) to match the scale of
    // totalPendingTokens passed to shouldTriggerAsyncObservation.
    const currentTokens =
      contextWindowTokens ??
      (await this.tokenCounter.countMessagesAsync(unobservedMessages)) + (record.pendingMessageTokens ?? 0);
    BufferingCoordinator.setObservationBoundary(bufferKey, currentTokens);

    // Set persistent flag so new instances (created per request) know buffering is in progress
    registerOp(record.id, 'bufferingObservation');
    runOMFlagWrite(lockKey, () => this.storage.setBufferingObservationFlag(record.id, true, currentTokens)).catch(
      err => {
        omError('[OM] Failed to set buffering observation flag', err);
      },
    );

    // Start the async operation - waits for any existing op to complete first
    const asyncOp = this.runAsyncBufferedObservation(
      record,
      threadId,
      unobservedMessages,
      bufferKey,
      writer,
      requestContext,
      observabilityContext,
    )
      .catch(err => {
        omError('[OM] async buffering observation failed', err);
      })
      .finally(() => {
        // Clean up the operation tracking, unless a later op already registered itself behind this one.
        if (BufferingCoordinator.asyncBufferingOps.get(bufferKey) === asyncOp) {
          BufferingCoordinator.asyncBufferingOps.delete(bufferKey);
        }
        // Clear persistent flag
        unregisterOp(record.id, 'bufferingObservation');
        return runOMFlagWrite(lockKey, () => this.storage.setBufferingObservationFlag(record.id, false)).catch(err => {
          omError('[OM] Failed to clear buffering observation flag', err);
        });
      });

    BufferingCoordinator.asyncBufferingOps.set(bufferKey, asyncOp);
    return { op: asyncOp };
  }

  /**
   * Internal method that waits for existing buffering operation and then runs new buffering.
   * This implements the mutex-wait behavior.
   */
  private async runAsyncBufferedObservation(
    record: ObservationalMemoryRecord,
    threadId: string,
    unobservedMessages: MastraDBMessage[],
    bufferKey: string,
    writer?: ProcessorStreamWriter,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
  ): Promise<void> {
    // Wait for any existing buffering operation to complete first (mutex behavior)
    const existingOp = BufferingCoordinator.asyncBufferingOps.get(bufferKey);
    if (existingOp) {
      try {
        await existingOp;
      } catch {
        // Previous op failed, continue with new one
      }
    }

    const releaseChunkWrite = BufferingCoordinator.trackChunkWrite(bufferKey);
    try {
      await this.bufferObservationChunk(
        record,
        threadId,
        unobservedMessages,
        bufferKey,
        releaseChunkWrite,
        writer,
        requestContext,
        observabilityContext,
      );
    } finally {
      releaseChunkWrite();
    }
  }

  private async bufferObservationChunk(
    record: ObservationalMemoryRecord,
    threadId: string,
    unobservedMessages: MastraDBMessage[],
    bufferKey: string,
    releaseChunkWrite: () => void,
    writer?: ProcessorStreamWriter,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
  ): Promise<void> {
    // Re-fetch record to get latest state after waiting
    const freshRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
    if (!freshRecord) {
      return;
    }

    // Determine the buffer cursor — the timestamp boundary beyond which we look for new messages.
    // Start from the static map (in-process), fall back to DB record (survives restarts).
    let bufferCursor = BufferingCoordinator.lastBufferedAtTime.get(bufferKey) ?? freshRecord.lastBufferedAtTime ?? null;

    // Advance the cursor if lastObservedAt is newer (e.g. sync observation ran after the last buffer)
    if (freshRecord.lastObservedAt) {
      const lastObserved = new Date(freshRecord.lastObservedAt);
      if (!bufferCursor || lastObserved > bufferCursor) {
        bufferCursor = lastObserved;
      }
    }

    // Filter messages to only those newer than the buffer cursor.
    // This prevents re-buffering messages that were already included in a previous chunk.
    let candidateMessages = this.getUnobservedMessages(unobservedMessages, freshRecord, {
      excludeBuffered: true,
      fallbackCursor: await this.getBoundaryCursor(freshRecord, unobservedMessages),
    });
    const preFilterCount = candidateMessages.length;
    if (bufferCursor) {
      candidateMessages = candidateMessages.filter(msg => {
        if (!msg.createdAt) return true; // include messages without timestamps
        return new Date(msg.createdAt) >= bufferCursor;
      });
    }

    omDebug(
      `[OM:bufferCursor] cursor=${bufferCursor?.toISOString() ?? 'null'}, unobserved=${unobservedMessages.length}, afterExcludeBuffered=${preFilterCount}, afterCursorFilter=${candidateMessages.length}`,
    );

    // Check if there's enough content to buffer
    const bufferTokens = this.observationConfig.bufferTokens ?? 5000;
    const minNewTokens = bufferTokens / 2;
    const newTokens = await this.tokenCounter.countMessagesAsync(candidateMessages);

    if (newTokens < minNewTokens) {
      return; // Not enough new content to buffer
    }
    if (!this.isNewerThanLastObservation(candidateMessages, freshRecord)) return;

    const messagesToBuffer = candidateMessages;

    // Seal the messages being buffered to prevent new parts from being added.
    // This ensures that any streaming content after this point goes to new messages,
    // preserving the boundary of what we're buffering.
    this.sealMessagesForBuffering(messagesToBuffer);

    // CRITICAL: Persist the sealed messages to storage immediately.
    // This ensures that:
    // 1. The seal metadata (sealedAt on last part) is saved to the database
    // 2. When MessageList creates new messages for streaming content after the seal,
    //    those new messages have their own IDs and don't overwrite the sealed messages
    // 3. The sealed messages remain intact with their content at the time of buffering
    try {
      await this.messageHistory.persistMessages({
        messages: messagesToBuffer,
        threadId,
        resourceId: freshRecord.resourceId ?? undefined,
      });
    } catch (err) {
      omError('[OM] Failed to persist sealed messages before buffering — skipping observation cycle', err);
      return;
    }

    // Generate cycle ID and capture start time
    const cycleId = `buffer-obs-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
    const startedAt = new Date().toISOString();
    const tokensToBuffer = await this.tokenCounter.countMessagesAsync(messagesToBuffer);

    const startMarker = createBufferingStartMarker({
      cycleId,
      operationType: 'observation',
      tokensToBuffer,
      recordId: freshRecord.id,
      threadId,
      threadIds: [threadId],
      config: this.getObservationMarkerConfig(),
    });
    // Same cutoff as the end marker's lookup, so a message saved after the cycle started never
    // takes the start marker the end marker then could not find.
    await this.persistMarkerToStorage(startMarker, threadId, freshRecord.resourceId ?? undefined, {
      notAfter: new Date(startedAt),
      preferMessages: messagesToBuffer,
    });

    // Emit buffering start marker without letting the stream writer create a separate data-only DB message.
    if (writer) {
      // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
      void writer.custom({ ...startMarker, transient: true }).catch(() => {});
    }

    omDebug(
      `[OM:bufferInput] cycleId=${cycleId}, msgCount=${messagesToBuffer.length}, msgTokens=${tokensToBuffer}, ids=${messagesToBuffer.map(m => `${m.id?.slice(0, 8)}@${m.createdAt ? new Date(m.createdAt).toISOString() : 'none'}`).join(',')}`,
    );

    await this.runBufferedObservationCycle(
      { threadId, resourceId: freshRecord.resourceId ?? undefined, trigger: 'async-buffer' },
      () =>
        ObservationStrategy.create(this, {
          record: freshRecord,
          threadId,
          resourceId: freshRecord.resourceId ?? undefined,
          messages: messagesToBuffer,
          cycleId,
          startedAt,
          writer,
          requestContext,
          observabilityContext,
          trigger: 'async-buffer',
          onBufferedChunkPersisted: async () => {
            // Update the buffer cursor so the next buffer skips older messages. The chunk's ids
            // exclude the ones it holds from that same millisecond.
            BufferingCoordinator.lastBufferedAtTime.set(bufferKey, this.getMaxMessageTimestamp(messagesToBuffer));
            releaseChunkWrite();
          },
        }).run(),
    );
  }

  // ════════════════════════════════════════════════════════════════════════════
  // HIGH-LEVEL API — semantic operations for programmatic use
  // ════════════════════════════════════════════════════════════════════════════

  /**
   * Trigger async buffered observation if the token count has crossed a new interval.
   *
   * Encapsulates the shouldTrigger check + startAsyncBufferedObservation call.
   * Returns whether buffering was actually triggered.
   */
  async triggerAsyncBuffering(opts: {
    threadId: string;
    resourceId?: string;
    record: ObservationalMemoryRecord;
    pendingTokens: number;
    unbufferedPendingTokens: number;
    unobservedMessages: MastraDBMessage[];
    threshold: number;
    writer?: ProcessorStreamWriter;
    requestContext?: RequestContext;
    observabilityContext?: ObservabilityContext;
  }): Promise<boolean> {
    if (!this.buffering.isAsyncObservationEnabled()) return false;

    const lockKey = this.buffering.getLockKey(opts.threadId, opts.resourceId);
    const shouldTrigger = this.buffering.shouldTriggerAsyncObservation(
      opts.pendingTokens,
      lockKey,
      opts.record,
      this.storage,
      opts.threshold,
    );

    if (shouldTrigger) {
      void this.trackBackgroundWork(
        this.startAsyncBufferedObservation(
          opts.record,
          opts.threadId,
          opts.unobservedMessages,
          lockKey,
          opts.writer,
          opts.unbufferedPendingTokens,
          opts.requestContext,
          opts.observabilityContext,
        ).then(({ op }) => op),
        lockKey,
      );
    }

    return shouldTrigger;
  }

  private isMessageList(value: MessageList | MastraDBMessage[]): value is MessageList {
    return !!value && typeof value === 'object' && 'get' in value && 'removeByIds' in value;
  }

  private removeIdsFromArray(messages: MastraDBMessage[], ids: string[]) {
    if (ids.length === 0) return;
    const idsSet = new Set(ids);
    for (let i = messages.length - 1; i >= 0; i--) {
      const msg = messages[i];
      if (msg?.id && idsSet.has(msg.id)) {
        messages.splice(i, 1);
      }
    }
  }

  /**
   * Mutate partially observed messages in place and return the fully observed
   * message IDs that should be removed from the live context.
   *
   * This is the shared activation-cleanup primitive used by both the processor
   * and AI SDK integrations: callers pass the current live messages, OM trims
   * any partially observed messages down to their unobserved parts, and OM
   * returns only the IDs that are safe to remove entirely.
   */
  async getObservedMessageIdsForCleanup(opts: {
    threadId: string;
    resourceId?: string;
    messages: MastraDBMessage[];
    observedMessageIds?: string[];
    retentionFloor?: number;
    /** Message ids that must never be removed (e.g. the in-flight turn's pending messages). */
    preserveMessageIds?: string[];
  }): Promise<string[]> {
    const { threadId, resourceId, messages, observedMessageIds, retentionFloor } = opts;
    const preserveSet = opts.preserveMessageIds?.length ? new Set(opts.preserveMessageIds) : null;

    const record = await this.getOrCreateRecord(threadId, resourceId);
    const effectiveObservedIds =
      observedMessageIds && observedMessageIds.length > 0
        ? observedMessageIds
        : Array.isArray(record.observedMessageIds)
          ? record.observedMessageIds
          : [];

    if (effectiveObservedIds.length === 0) {
      return [];
    }

    const observedSet = new Set(effectiveObservedIds);
    const idsToRemove = new Set<string>();
    const removalOrder: string[] = [];
    let skipped = 0;
    let backoffTriggered = false;
    const retentionCounter = typeof retentionFloor === 'number' ? new TokenCounter() : null;

    // A transcript's token count is the sum of its per-message counts plus a fixed
    // overhead (zero when empty), so the retention check tracks the remaining
    // count incrementally instead of re-counting every message for each candidate.
    const tokensById = new Map<string, number>();
    let remainingTokens = 0;
    let remainingIds = 0;
    if (retentionCounter) {
      const countable = messages.filter(m => m?.id && m.id !== 'om-continuation');
      remainingTokens = retentionCounter.countMessages(countable);
      for (const m of countable) {
        tokensById.set(m.id, (tokensById.get(m.id) ?? 0) + retentionCounter.countMessage(m));
      }
      remainingIds = tokensById.size;
    }
    const remainingCount = (tokens: number, ids: number) => (ids === 0 ? 0 : tokens);

    for (const msg of messages) {
      if (!msg?.id || msg.id === 'om-continuation' || !observedSet.has(msg.id)) continue;
      if (preserveSet?.has(msg.id)) {
        skipped += 1;
        continue;
      }

      const unobservedParts = getUnobservedParts(msg);
      const totalParts = msg.content?.parts?.length ?? 0;

      if (unobservedParts.length > 0 && unobservedParts.length < totalParts) {
        const tokensBefore = retentionCounter ? retentionCounter.countMessage(msg) : 0;
        msg.content.parts = unobservedParts;
        if (retentionCounter) {
          const delta = retentionCounter.countMessage(msg) - tokensBefore;
          tokensById.set(msg.id, (tokensById.get(msg.id) ?? 0) + delta);
          if (!idsToRemove.has(msg.id)) {
            remainingTokens += delta;
          }
        }
        continue;
      }

      const alreadyRemoved = idsToRemove.has(msg.id);
      const msgTokens = tokensById.get(msg.id) ?? 0;

      if (retentionCounter && typeof retentionFloor === 'number') {
        const idsIfRemoved = alreadyRemoved ? remainingIds : remainingIds - 1;
        const tokensIfRemoved = alreadyRemoved ? remainingTokens : remainingTokens - msgTokens;
        if (remainingCount(tokensIfRemoved, idsIfRemoved) < retentionFloor) {
          skipped += 1;
          backoffTriggered = true;
          break;
        }
      }

      if (!alreadyRemoved) {
        remainingTokens -= msgTokens;
        remainingIds -= 1;
      }
      idsToRemove.add(msg.id);
      removalOrder.push(msg.id);
    }

    if (retentionCounter && typeof retentionFloor === 'number' && idsToRemove.size > 0) {
      while (remainingCount(remainingTokens, remainingIds) < retentionFloor && removalOrder.length > 0) {
        const restoreId = removalOrder.pop()!;
        if (idsToRemove.delete(restoreId)) {
          remainingTokens += tokensById.get(restoreId) ?? 0;
          remainingIds += 1;
        }
        skipped += 1;
        backoffTriggered = true;
      }
    }

    omDebug(
      `[OM:cleanupActivation] matched=${idsToRemove.size}, skipped=${skipped}, backoffTriggered=${backoffTriggered}`,
    );

    return [...idsToRemove];
  }

  /**
   * Clean up observed content from either a live MessageList or a plain message array.
   *
   * - MessageList input: mutates the live container in place and returns the remaining messages
   * - Array input: mutates the array in place and returns it
   *
   * This is the shared cleanup primitive intended for both processor and non-processor
   * integrations. The processor may still pass sealedIds/state so marker/fallback cleanup
   * can persist messages safely, but callers that do not need that bookkeeping can omit it.
   */
  /** @internal Used by ObservationStep. */
  async cleanupMessages(opts: {
    threadId: string;
    resourceId?: string;
    messages: MessageList | MastraDBMessage[];
    observedMessageIds?: string[];
    retentionFloor?: number;
    /** Message ids that must never be removed (e.g. the in-flight turn's pending messages). */
    preserveMessageIds?: string[];
  }): Promise<MastraDBMessage[]> {
    const { threadId, resourceId, observedMessageIds, retentionFloor, preserveMessageIds } = opts;
    const messageList = this.isMessageList(opts.messages) ? opts.messages : undefined;
    const allMsgs: MastraDBMessage[] = messageList
      ? getObservableMessages(messageList)
      : (opts.messages as MastraDBMessage[]);

    let markerIdx = -1;
    let markerMsg: MastraDBMessage | null = null;

    for (let i = allMsgs.length - 1; i >= 0; i--) {
      const msg = allMsgs[i];
      if (!msg) continue;
      if (findLastCompletedObservationBoundary(msg) !== -1) {
        markerIdx = i;
        markerMsg = msg;
        break;
      }
    }

    omDebug(
      `[OM:cleanupBranch] allMsgs=${allMsgs.length}, markerFound=${markerIdx !== -1}, markerIdx=${markerIdx}, observedMessageIds=${observedMessageIds?.length ?? 'undefined'}`,
    );

    if (observedMessageIds && observedMessageIds.length > 0) {
      const idsToRemoveList = await this.getObservedMessageIdsForCleanup({
        threadId,
        resourceId,
        messages: allMsgs,
        observedMessageIds,
        retentionFloor,
        preserveMessageIds,
      });

      if (messageList) {
        if (idsToRemoveList.length > 0) {
          messageList.removeByIds(idsToRemoveList, { pruned: true });
        }
        return messageList.get.all.db();
      }

      this.removeIdsFromArray(allMsgs, idsToRemoveList);
      return allMsgs;
    }

    if (markerMsg && markerIdx !== -1) {
      const idsToRemove: string[] = [];
      const messagesToSave: MastraDBMessage[] = [];

      const preserveSet = preserveMessageIds?.length ? new Set(preserveMessageIds) : null;
      for (let i = 0; i < markerIdx; i++) {
        const msg = allMsgs[i];
        if (msg?.id && msg.id !== 'om-continuation' && !preserveSet?.has(msg.id)) {
          idsToRemove.push(msg.id);
          messagesToSave.push(msg);
        }
      }

      messagesToSave.push(markerMsg);

      // The marker anchor itself may be an in-flight message (e.g. the step-0
      // seeded response message) — preserved ids must never be trimmed or removed.
      const preserveMarker = Boolean(markerMsg.id && preserveSet?.has(markerMsg.id));
      if (!preserveMarker) {
        const unobservedParts = getUnobservedParts(markerMsg);
        if (unobservedParts.length === 0) {
          if (markerMsg.id) idsToRemove.push(markerMsg.id);
        } else if (unobservedParts.length < (markerMsg.content?.parts?.length ?? 0)) {
          markerMsg.content.parts = unobservedParts;
        }
      }

      if (messageList) {
        if (idsToRemove.length > 0) {
          messageList.removeByIds(idsToRemove, { pruned: true });
        }

        if (messagesToSave.length > 0) {
          await this.persistMessages(messagesToSave, threadId, resourceId);
        }

        omDebug(`[OM:cleanupMarker] removed ${idsToRemove.length} messages, saved ${messagesToSave.length}`);
        return messageList.get.all.db();
      }

      this.removeIdsFromArray(allMsgs, idsToRemove);
      return allMsgs;
    }

    // No observed IDs and no marker — nothing to clean up.
    // Return messages unchanged.
    return messageList ? messageList.get.all.db() : allMsgs;
  }

  /**
   * Clean up the message context after a successful observation.
   *
   * Handles both activation-based cleanup (using observedMessageIds) and
   * marker-based cleanup (using observation boundary markers). Respects
   * retention floors to prevent removing too many messages.
   */
  async cleanupObservedContext(opts: {
    messageList: MessageList;
    threadId: string;
    resourceId?: string;
    observedMessageIds?: string[];
    retentionFloor?: number;
  }): Promise<void> {
    const { messageList, threadId, resourceId, observedMessageIds, retentionFloor } = opts;
    await this.cleanupMessages({
      threadId,
      resourceId,
      messages: messageList,
      observedMessageIds,
      retentionFloor,
    });
  }

  /**
   * Reset buffering state after a successful observation activation.
   *
   * Clears the lastBufferedBoundary, buffering flag, and optionally cleans up
   * static maps for activated message IDs.
   */
  /** @internal Used by ObservationStep. */
  async resetBufferingState(opts: {
    threadId: string;
    resourceId?: string;
    recordId: string;
    activatedMessageIds?: string[];
    abortSignal?: AbortSignal;
  }): Promise<void> {
    const { threadId, resourceId, recordId, activatedMessageIds, abortSignal } = opts;
    const lockKey = this.buffering.getLockKey(threadId, resourceId);
    const bufKey = this.buffering.getObservationBufferKey(lockKey);

    BufferingCoordinator.setObservationBoundary(bufKey, 0);
    try {
      // The activation or observation already committed, so the reset still runs if the owner
      // cancels while it waits for the commit queue.
      const reset = this.trackBackgroundWork(
        runOMFlagWrite(lockKey, () => this.storage.setBufferingObservationFlag(recordId, false, 0)).catch(() => {}),
        lockKey,
      );
      await waitWithAbort(reset, abortSignal);
    } finally {
      if (activatedMessageIds && activatedMessageIds.length > 0) {
        this.buffering.cleanupStaticMaps(threadId, resourceId, activatedMessageIds);
      }
    }
  }

  /**
   * Build the observation system message string for injection into an LLM prompt.
   *
   * Loads thread metadata (currentTask, suggestedResponse), formats observations
   * with context prompts and instructions, and returns the fully-formed string.
   * Returns recall guidance even without observations when retrieval is enabled;
   * otherwise returns undefined when no observations exist.
   *
   * This is the public entry point for context formatting — used by both
   * Memory.getContext() (standalone) and the processor (via injectObservationsIntoMessages).
   *
   * @example
   * ```ts
   * const systemMsg = await om.buildContextSystemMessage({ threadId: 'thread-1' });
   * if (systemMsg) {
   *   const result = await generateText({ system: systemMsg, messages });
   * }
   * ```
   */
  async buildContextSystemMessage(opts: {
    threadId: string;
    resourceId?: string;
    record?: ObservationalMemoryRecord | null;
    unobservedContextBlocks?: string;
    currentDate?: Date;
  }): Promise<string | undefined> {
    const parts = await this.buildContextSystemMessages(opts);
    return parts?.join('\n\n');
  }

  /**
   * Build observation context as an array of system message chunks.
   * Each chunk is a separate system message for better LLM cache hit rates.
   * Used by the processor to inject multiple system messages.
   * @internal
   */
  async buildContextSystemMessages(opts: {
    threadId: string;
    resourceId?: string;
    record?: ObservationalMemoryRecord | null;
    unobservedContextBlocks?: string;
    currentDate?: Date;
    /** @internal The stored thread when the caller already read it; read here when omitted. */
    thread?: StorageThreadType | null;
  }): Promise<string[] | undefined> {
    const { threadId, resourceId, unobservedContextBlocks } = opts;
    // null means the read-only caller already checked storage; do not create a record.
    const record = opts.record === undefined ? await this.getOrCreateRecord(threadId, resourceId) : opts.record;

    if (!record?.activeObservations) {
      // Recall can browse raw history even before the first observation exists.
      if (this.retrieval) {
        return [
          getRetrievalInstructions(
            this.retrievalScope,
            this.retrievalInstructions,
            this.retrievalSearch,
            this.storage.supportsObservationalMemoryHistorySearch === true,
          ),
        ];
      }
      return undefined;
    }

    // Read thread metadata for continuation hints. A persisted hint is only injected while a
    // pipeline can still produce it — once observation and reflection both disable a section,
    // a stale value stored by an earlier configuration must not keep steering the actor.
    const thread = opts.thread !== undefined ? opts.thread : await this.storage.getThreadById({ threadId });
    const omMetadata = getThreadOMMetadata(thread?.metadata);
    const activeExtractors = [...this.observationConfig.extractors, ...this.reflectionConfig.extractors];
    const currentTask = activeExtractors.some(extractor => extractor.slug === 'current-task')
      ? omMetadata?.currentTask
      : undefined;
    const suggestedResponse = activeExtractors.some(extractor => extractor.slug === 'suggested-response')
      ? omMetadata?.suggestedResponse
      : undefined;
    const currentDate = opts.currentDate ?? new Date();

    return this.formatObservationsForContext(
      record.activeObservations,
      currentTask,
      suggestedResponse,
      omMetadata?.extracted,
      unobservedContextBlocks,
      currentDate,
      this.retrieval,
      record.observedTimezone,
    );
  }

  /**
   * Get unobserved messages from other threads for resource-scoped observation.
   *
   * Lists all threads for the resource, filters to unobserved messages,
   * and formats them as context blocks.
   */
  /** @internal Used by ObservationTurn. */
  async getOtherThreadsContext(resourceId: string, currentThreadId: string): Promise<string | undefined> {
    const currentThread = await this.storage.getThreadById({ threadId: currentThreadId, resourceId });
    if (currentThread && parseThreadBranchMetadata(currentThread)) return undefined;

    const { threads: allThreads } = await this.storage.listThreads({ filter: { resourceId } });
    const messagesByThread = new Map<string, MastraDBMessage[]>();

    // Fetch the OM record once so we can fall back to its lastObservedAt
    // for threads whose metadata was never stamped.  See #15265.
    const record = await this.getRecord(currentThreadId, resourceId);
    const recordLastObservedAt = record?.lastObservedAt;
    const persistedObservedMessageIds = new Set([
      ...this.observedMessageIds,
      ...(Array.isArray(record?.observedMessageIds) ? record.observedMessageIds : []),
      ...(record ? getDurableObservedMessageIds(record) : []),
      ...(Array.isArray(record?.bufferedMessageIds) ? record.bufferedMessageIds : []),
      ...(record ? getBufferedChunks(record).flatMap(chunk => chunk.messageIds ?? []) : []),
    ]);

    for (const thread of allThreads) {
      if (
        thread.id === currentThreadId ||
        Object.prototype.hasOwnProperty.call(thread.metadata ?? {}, MASTRA_THREAD_BRANCH_METADATA_KEY)
      ) {
        continue;
      }

      const omMetadata = getThreadOMMetadata(thread.metadata);
      const threadLastObservedAt = omMetadata?.lastObservedAt ?? recordLastObservedAt;
      const startDate = threadLastObservedAt ? new Date(threadLastObservedAt) : undefined;

      // With no cursor at all, show only the thread's newest window, not its whole history.
      const threadMessages =
        startDate || !record
          ? (
              await this.storage.listMessages({
                threadId: thread.id,
                perPage: false,
                orderBy: { field: 'createdAt', direction: 'ASC' },
                filter: startDate ? { dateRange: { start: startDate } } : undefined,
              })
            ).messages
          : await readThreadWindow(this.storage, thread.id, undefined, {
              tokenCounter: this.tokenCounter,
              windowTokens: this.getHistoryWindowTokens(record),
              skip: message => message.role === 'system' || isWorkingMemoryStateSignal(message),
            });

      const filtered = threadMessages.filter(
        message => !persistedObservedMessageIds.has(message.id) && !isWorkingMemoryStateSignal(message),
      );

      if (filtered.length > 0) {
        messagesByThread.set(thread.id, filtered);
      }
    }

    if (messagesByThread.size === 0) return undefined;
    const blocks = await this.formatUnobservedContextBlocks(
      messagesByThread,
      currentThreadId,
      record?.observedTimezone,
    );
    return blocks || undefined;
  }

  /**
   * Save the pending message token count on a record, under the record's commit lock.
   *
   * This is the step's last write, so it also waits for this process's queued buffering-flag
   * writes. The next step can run in another process, which knows a buffer is running only from
   * the stored flag and `lastBufferedAtTokens`; if they had not landed it would start a second
   * buffer over the same messages. The two queues run side by side, so the step waits for the
   * slower of the two writes, not both in turn. It waits for the flag writes even when its own
   * write fails, since the caller carries on to the next step. An aborted step stops waiting: a
   * queued barrier rejects at once on abort.
   * @internal
   */
  async setPendingMessageTokens(opts: {
    recordId: string;
    threadId: string;
    resourceId?: string;
    pendingTokens: number;
    abortSignal?: AbortSignal;
  }): Promise<void> {
    const { recordId, threadId, resourceId, pendingTokens, abortSignal } = opts;
    const lockKey = this.buffering.getLockKey(threadId, resourceId);
    const [tokens, flags] = await Promise.allSettled([
      runOMCommit(lockKey, () => this.storage.setPendingMessageTokens(recordId, pendingTokens), { abortSignal }),
      runOMFlagWrite(lockKey, async () => {}, { abortSignal }),
    ]);
    if (tokens.status === 'rejected') throw tokens.reason;
    if (flags.status === 'rejected') throw flags.reason;
  }

  /**
   * Emit debug event and stream progress for UI feedback.
   */
  async emitProgress(opts: {
    record: ObservationalMemoryRecord;
    pendingTokens: number;
    threshold: number;
    effectiveObservationTokensThreshold: number;
    currentObservationTokens: number;
    writer?: ProcessorStreamWriter;
    stepNumber: number;
    threadId: string;
    resourceId?: string;
  }): Promise<void> {
    const {
      record,
      pendingTokens,
      threshold,
      effectiveObservationTokensThreshold,
      currentObservationTokens,
      writer,
      stepNumber,
      threadId,
      resourceId,
    } = opts;

    this.emitDebugEvent({
      type: 'step_progress',
      timestamp: new Date(),
      threadId,
      resourceId: resourceId ?? '',
      stepNumber,
      finishReason: 'unknown',
      pendingTokens,
      threshold,
      thresholdPercent: Math.round((pendingTokens / threshold) * 100),
      willSave: pendingTokens >= threshold,
      willObserve: pendingTokens >= threshold,
    });

    if (writer) {
      const bufferedChunks = getBufferedChunks(record);
      const bufferedObservationTokens = bufferedChunks.reduce((sum, chunk) => sum + (chunk.tokenCount ?? 0), 0);
      const rawBufferedMessageTokens = bufferedChunks.reduce((sum, chunk) => sum + (chunk.messageTokens ?? 0), 0);
      const bufferedMessageTokens = Math.min(rawBufferedMessageTokens, pendingTokens);

      const projectedMessageRemoval = calculateProjectedMessageRemoval(
        bufferedChunks,
        this.observationConfig.bufferActivation ?? 1,
        getMaxThreshold(this.getEffectiveMessageTokens(record)),
        pendingTokens,
      );

      let obsBufferStatus: 'idle' | 'running' | 'complete' = 'idle';
      if (record.isBufferingObservation) obsBufferStatus = 'running';
      else if (bufferedChunks.length > 0) obsBufferStatus = 'complete';

      let refBufferStatus: 'idle' | 'running' | 'complete' = 'idle';
      if (record.isBufferingReflection) refBufferStatus = 'running';
      else if (record.bufferedReflection && record.bufferedReflection.length > 0) refBufferStatus = 'complete';

      const statusPart: DataOmStatusPart = {
        type: 'data-om-status',
        data: {
          windows: {
            active: {
              messages: { tokens: pendingTokens, threshold },
              observations: { tokens: currentObservationTokens, threshold: effectiveObservationTokensThreshold },
            },
            buffered: {
              observations: {
                chunks: bufferedChunks.length,
                messageTokens: bufferedMessageTokens,
                projectedMessageRemoval,
                observationTokens: bufferedObservationTokens,
                status: obsBufferStatus,
              },
              reflection: {
                inputObservationTokens: record.bufferedReflectionInputTokens ?? 0,
                observationTokens: record.bufferedReflectionTokens ?? 0,
                status: refBufferStatus,
              },
            },
          },
          recordId: record.id,
          threadId,
          stepNumber,
          generationCount: record.generationCount,
        },
      };
      omDebug(
        `[OM:status] step=${stepNumber} msgs=${pendingTokens}/${threshold} obs=${currentObservationTokens}/${effectiveObservationTokensThreshold} gen=${record.generationCount}`,
      );
      await writer.custom({ ...statusPart, transient: true }).catch(() => {});
    }
  }

  /**
   * Get the current observation status for a thread/resource.
   *
   * Loads unobserved messages from storage, counts tokens, and checks against
   * configured thresholds. Returns a comprehensive status object that tells the
   * caller what actions are needed.
   *
   * This is a pure read operation with no side effects.
   *
   * @example
   * ```ts
   * const status = await om.getStatus({ threadId });
   * if (status.shouldObserve && status.canActivate) {
   *   await om.activate({ threadId });
   * } else if (status.shouldObserve && !status.inAsyncObservationBand) {
   *   // At/above blockAfter (or async buffering disabled): observe synchronously
   *   await om.observe({ threadId });
   * } else if (status.shouldBuffer) {
   *   // Below the threshold, or in the threshold→blockAfter band: buffer in the background
   *   await om.buffer({ threadId });
   * }
   * if (status.shouldReflect) {
   *   await om.reflect(threadId);
   * }
   * ```
   */
  async getStatus(opts: {
    threadId: string;
    resourceId?: string;
    messages?: MastraDBMessage[];
    /** Pre-loaded record to skip the initial storage read. */
    record?: ObservationalMemoryRecord;
  }): Promise<{
    record: ObservationalMemoryRecord;
    pendingTokens: number;
    threshold: number;
    effectiveObservationTokensThreshold: number;
    unbufferedPendingTokens: number;
    shouldObserve: boolean;
    shouldBuffer: boolean;
    shouldReflect: boolean;
    bufferedChunkCount: number;
    bufferedChunkTokens: number;
    canActivate: boolean;
    asyncObservationEnabled: boolean;
    asyncReflectionEnabled: boolean;
    /** Resolved absolute observation blockAfter (only set when async observation is enabled). */
    observationBlockAfter?: number;
    /**
     * Pending tokens are in the threshold→blockAfter band: past the observation
     * threshold but below blockAfter, so async buffering/activation should be
     * used instead of a blocking synchronous observation.
     */
    inAsyncObservationBand: boolean;
    scope: 'resource' | 'thread';
  }> {
    const { threadId, resourceId, record: providedRecord, messages } = opts;
    const record = providedRecord ?? (await this.getOrCreateRecord(threadId, resourceId));
    const currentObservationTokens = record.observationTokenCount ?? 0;

    // Use provided messages or load from storage
    let unobservedMessages: MastraDBMessage[];
    if (messages) {
      unobservedMessages = this.getUnobservedMessages(messages, record, {
        fallbackCursor: await this.getBoundaryCursor(record, messages),
      });
    } else {
      const rawMessages = await this.loadMessagesFromStorage(threadId, resourceId, record);
      unobservedMessages = this.getUnobservedMessages(rawMessages, record, {
        fallbackCursor: await this.getBoundaryCursor(record, rawMessages),
      });
    }

    // Count tokens
    const contextWindowTokens = await this.tokenCounter.countMessagesAsync(unobservedMessages);
    let otherThreadTokens = 0;
    if (this.scope === 'resource' && resourceId) {
      const otherContext = await this.getOtherThreadsContext(resourceId, threadId);
      otherThreadTokens = otherContext ? this.tokenCounter.countString(otherContext) : 0;
    }
    const pendingTokens = Math.max(0, contextWindowTokens + otherThreadTokens);

    // Calculate observation threshold (use per-record override if set)
    const threshold = calculateDynamicThreshold(this.getEffectiveMessageTokens(record), currentObservationTokens);

    // Buffering status
    const bufferedChunks = getBufferedChunks(record);
    const bufferedChunkCount = bufferedChunks.length;
    const bufferedChunkTokens = bufferedChunks.reduce((sum, chunk) => sum + (chunk.messageTokens ?? 0), 0);

    // Should buffer? Check interval boundary using DB-backed state.
    // Buffering is also allowed in the threshold→blockAfter band: reaching the
    // observation threshold without a buffered chunk must kick off background
    // buffering (so a chunk becomes activatable) rather than leaving sync
    // observation as the only way out of the band.
    const asyncObservationEnabled = this.buffering.isAsyncObservationEnabled();
    const observationBlockAfter = asyncObservationEnabled ? this.getEffectiveObservationBlockAfter(record) : undefined;
    const inAsyncObservationBand =
      observationBlockAfter !== undefined && pendingTokens >= threshold && pendingTokens < observationBlockAfter;
    let shouldBuffer = false;
    if (asyncObservationEnabled && (pendingTokens < threshold || inAsyncObservationBand)) {
      const lockKey = this.buffering.getLockKey(threadId, resourceId);
      shouldBuffer = this.buffering.shouldTriggerAsyncObservation(
        pendingTokens,
        lockKey,
        record,
        this.storage,
        threshold,
      );
    }

    // Should observe?
    const shouldObserve = pendingTokens >= threshold;

    // Should reflect? (use per-record override if set)
    const reflectThreshold = getMaxThreshold(this.getEffectiveReflectionTokens(record));
    const shouldReflect = currentObservationTokens >= reflectThreshold;

    // Can activate?
    const canActivate = bufferedChunkCount > 0;

    // Effective observation tokens threshold (for shared budget UI display)
    const effectiveMessageTokens = this.getEffectiveMessageTokens(record);
    const isSharedBudget = typeof effectiveMessageTokens !== 'number';
    const totalBudget = isSharedBudget ? (effectiveMessageTokens as { min: number; max: number }).max : 0;
    const effectiveObservationTokensThreshold = isSharedBudget
      ? Math.max(totalBudget - threshold, 1000)
      : reflectThreshold;

    const unbufferedPendingTokens = Math.max(0, pendingTokens - bufferedChunkTokens);

    return {
      record,
      pendingTokens,
      threshold,
      effectiveObservationTokensThreshold,
      unbufferedPendingTokens,
      shouldObserve,
      shouldBuffer,
      shouldReflect,
      bufferedChunkCount,
      bufferedChunkTokens,
      canActivate,
      asyncObservationEnabled,
      asyncReflectionEnabled: this.buffering.isAsyncReflectionEnabled(),
      observationBlockAfter,
      inAsyncObservationBand,
      scope: this.scope,
    };
  }

  /**
   * Finalize the observation lifecycle: activate any remaining buffered chunks,
   * then observe if the threshold is crossed.
   *
   * Call this at the end of a conversation, session, or turn sequence to ensure
   * no buffered observations are left orphaned and the observation cursor is
   * advanced. Produces a clean terminal state (no pending chunks, cursor up to date).
   *
   * @example
   * ```ts
   * // After all turns are complete
   * const result = await om.finalize({ threadId });
   * // result.activated: true if buffered chunks were promoted
   * // result.observed: true if a full observation pass ran
   * ```
   */
  async finalize(opts: { threadId: string; resourceId?: string; messages?: MastraDBMessage[] }): Promise<{
    activated: boolean;
    observed: boolean;
    reflected: boolean;
    record: ObservationalMemoryRecord;
  }> {
    const { threadId, resourceId, messages } = opts;
    let activated = false;
    let observed = false;
    let reflected = false;

    // Wait for any in-flight buffer operations to complete
    await BufferingCoordinator.awaitBuffering(threadId, resourceId ?? null, this.scope);

    // Activate any remaining buffered chunks
    const preStatus = await this.getStatus({ threadId, resourceId, messages });
    if (preStatus.canActivate) {
      const actResult = await this.activate({ threadId, resourceId, messages });
      activated = actResult.activated;
    }

    // Observe if threshold is crossed (advances the cursor)
    const postStatus = await this.getStatus({ threadId, resourceId, messages });
    if (postStatus.shouldObserve) {
      const obsResult = await this.observe({ threadId, resourceId, messages });
      observed = obsResult.observed;
    }

    // Reflect if observation tokens exceed reflection threshold
    const reflectStatus = await this.getStatus({ threadId, resourceId });
    if (reflectStatus.shouldReflect) {
      const refResult = await this.reflect(threadId, resourceId);
      reflected = refResult.reflected;
    }

    const record = await this.getOrCreateRecord(threadId, resourceId);
    return { activated, observed, reflected, record };
  }

  /**
   * Return only the messages that haven't been fully observed yet.
   *
   * Use this to prune observed messages from an in-memory message array,
   * preventing unbounded context growth across steps in a multi-step loop.
   * This is the array-based equivalent of the processor's `cleanupObservedContext()`.
   *
   * @example
   * ```ts
   * // In a prepareStep hook, prune before sending to the model
   * messages = await om.pruneObserved({ threadId, messages });
   * ```
   */
  async pruneObserved(opts: {
    threadId: string;
    resourceId?: string;
    messages: MastraDBMessage[];
  }): Promise<MastraDBMessage[]> {
    const { threadId, resourceId, messages } = opts;
    const record = await this.getOrCreateRecord(threadId, resourceId);
    return this.getUnobservedMessages(messages, record, {
      fallbackCursor: await this.getBoundaryCursor(record, messages),
    });
  }

  /**
   * Load unobserved messages from storage for a thread/resource.
   *
   * Fetches the OM record, queries storage for messages after the
   * lastObservedAt cursor, then applies part-level filtering so
   * partially-observed messages only include their unobserved parts.
   *
   * Use this when you need to load stored conversation history that
   * hasn't been observed yet (e.g. in a stateless gateway proxy that
   * only receives the latest message from the HTTP request).
   */
  async loadUnobservedMessages(opts: {
    threadId: string;
    resourceId?: string;
    /** The record the caller just read, to skip reading it again. */
    record?: ObservationalMemoryRecord;
  }): Promise<MastraDBMessage[]> {
    const { threadId, resourceId } = opts;
    const record = opts.record ?? (await this.getOrCreateRecord(threadId, resourceId));
    const rawMessages = await this.loadMessagesFromStorage(threadId, resourceId, record);
    return this.getUnobservedMessages(rawMessages, record, {
      fallbackCursor: await this.getBoundaryCursor(record, rawMessages),
    });
  }

  /**
   * Create a buffered observation chunk without merging into active observations.
   *
   * Loads unobserved messages from storage (filtered by the buffer cursor to avoid
   * re-buffering), calls the observer LLM, and stores the result as a pending
   * buffered chunk in the DB. The chunk can later be merged into active observations
   * via `activate()`.
   *
   * This is a synchronous (awaited) operation — the caller decides whether to
   * `await` it or fire-and-forget. All state lives in storage; no in-process
   * coordination is needed.
   *
   * @example
   * ```ts
   * const status = await om.getStatus({ threadId });
   * if (status.shouldBuffer) {
   *   await om.buffer({ threadId });
   * }
   * ```
   */
  /** @internal Used by ObservationStep. */
  async buffer(opts: {
    threadId: string;
    resourceId?: string;
    messages?: MastraDBMessage[];
    /** The freshly-counted pending token count from the caller. If not provided,
     *  falls back to record.pendingMessageTokens (which may be stale). */
    pendingTokens?: number;
    /** Pre-loaded record to skip the initial getOrCreateRecord() fetch.
     *  When called fire-and-forget, passing the record avoids an async gap
     *  before lastBufferedBoundary is set and exposes buffering state to same-step callers. */
    record?: ObservationalMemoryRecord;
    writer?: ProcessorStreamWriter;
    agent?: ProcessorContext['agent'];
    sendSignal?: ProcessorContext['sendSignal'];
    sendStateSignal?: ProcessorContext['sendStateSignal'];
    requestContext?: RequestContext;
    currentModel?: ObservationModelContext;
    observabilityContext?: ObservabilityContext;
    /** Allow idle-triggered buffering to observe any non-empty candidate set. */
    skipMinimumTokenCheck?: boolean;
    /** Called with the final candidate messages after cursor filtering, before the observer runs.
     *  Use this to seal messages in a live MessageList and persist them to storage. */
    beforeBuffer?: (candidates: MastraDBMessage[]) => Promise<void>;
  }): Promise<{
    buffered: boolean;
    record: ObservationalMemoryRecord;
  }> {
    const { threadId, resourceId, requestContext, observabilityContext } = opts;

    let record = opts.record ?? (await this.getOrCreateRecord(threadId, resourceId));
    const inMemoryRecord = record;

    // Check if buffering is enabled
    if (!this.buffering.isAsyncObservationEnabled()) {
      return { buffered: false, record };
    }

    // Check if another process is already buffering (and the op is genuinely active)
    if (record.isBufferingObservation && isOpActiveInProcess(record.id, 'bufferingObservation')) {
      return { buffered: false, record };
    }

    // Use the caller-provided pendingTokens if available (processor passes the freshly-counted
    // value from in-memory messages), otherwise fall back to the DB-stored value.
    const currentTokens = opts.pendingTokens ?? record.pendingMessageTokens ?? 0;
    const lockKey = this.buffering.getLockKey(threadId, resourceId);
    const bufferKey = this.buffering.getObservationBufferKey(lockKey);

    // Set lastBufferedBoundary IMMEDIATELY (before ANY async work) to prevent
    // shouldTriggerAsyncObservation from triggering again on the next step.
    // This MUST happen before the first await when buffer() is called fire-and-forget.
    // The op owns the boundary until anything else writes it (see recordBufferedChunk).
    const boundaryOwner = Symbol('observation-boundary');
    BufferingCoordinator.setObservationBoundary(bufferKey, currentTokens, boundaryOwner);

    // Queue behind any existing buffering operation (mutex behavior). Reading the previous op and
    // registering this one happen before any await, so concurrent calls form a chain instead of
    // all seeing the same predecessor and then observing the same messages in parallel.
    const existingOp = BufferingCoordinator.asyncBufferingOps.get(bufferKey);
    let resolveOp: () => void;
    const opPromise = new Promise<void>(resolve => {
      resolveOp = resolve;
    });
    BufferingCoordinator.asyncBufferingOps.set(bufferKey, opPromise);

    if (existingOp) {
      try {
        await existingOp;
      } catch {
        // Previous op failed, continue with new one
      }
    }

    // Set persistent flag and register op. A stale flag left by a crashed process needs no clear
    // first: this write sets it. Unregister under the same id: `record` is replaced by the
    // fresh head below, which a rollover may have given a new id.
    const opRecordId = record.id;
    registerOp(opRecordId, 'bufferingObservation');
    const releaseChunkWrite = BufferingCoordinator.trackChunkWrite(bufferKey);
    // Waiting for the previous op may have let an activation reset the boundary (or a later op
    // take it); then this op no longer persists its starting boundary.
    const ownsStartBoundary = BufferingCoordinator.ownsObservationBoundary(bufferKey, boundaryOwner);
    inMemoryRecord.isBufferingObservation = true;
    if (ownsStartBoundary) inMemoryRecord.lastBufferedAtTokens = currentTokens;
    runOMFlagWrite(lockKey, () =>
      this.storage.setBufferingObservationFlag(record.id, true, ownsStartBoundary ? currentTokens : undefined),
    ).catch(err => {
      omError('[OM] Failed to set buffering observation flag', err);
    });

    const setBufferingState = (isBufferingObservation: boolean, lastBufferedAtTokens?: number) => {
      inMemoryRecord.isBufferingObservation = isBufferingObservation;
      record.isBufferingObservation = isBufferingObservation;
      if (lastBufferedAtTokens !== undefined) {
        inMemoryRecord.lastBufferedAtTokens = lastBufferedAtTokens;
        record.lastBufferedAtTokens = lastBufferedAtTokens;
      }
    };

    let flagCleared = false;

    try {
      // Keep the caller's turn-scoped record current while using a fresh storage snapshot
      // for the asynchronous write path.
      record = (await this.storage.getObservationalMemory(record.threadId, record.resourceId)) ?? record;

      // Load messages: use provided or load from storage
      let candidateMessages: MastraDBMessage[];
      let branchParticipant = false;
      if (opts.messages) {
        candidateMessages = this.getUnobservedMessages(opts.messages, record, {
          excludeBuffered: true,
          fallbackCursor: await this.getBoundaryCursor(record, opts.messages),
        });
      } else {
        const participation = await getThreadBranchParticipation(this.storage, threadId);
        branchParticipant = participation.participant;
        const rawMessages = await this.loadMessagesFromStorage(threadId, resourceId, record, participation);
        candidateMessages = this.getUnobservedMessages(rawMessages, record, {
          excludeBuffered: true,
          fallbackCursor: await this.getBoundaryCursor(record, rawMessages),
        });
      }

      // Apply cursor filtering only for storage-loaded, non-branch messages. Branch paths
      // may contain unobserved messages tied at the cursor timestamp, so their ID sets are authoritative.
      if (!opts.messages && !branchParticipant) {
        let bufferCursor = BufferingCoordinator.lastBufferedAtTime.get(bufferKey) ?? record.lastBufferedAtTime ?? null;
        if (record.lastObservedAt) {
          const lastObserved = new Date(record.lastObservedAt);
          if (!bufferCursor || lastObserved > bufferCursor) {
            bufferCursor = lastObserved;
          }
        }

        if (bufferCursor) {
          candidateMessages = candidateMessages.filter(msg => {
            if (!msg.createdAt) return true;
            return new Date(msg.createdAt) >= bufferCursor;
          });
        }
      }

      // Check minimum token threshold
      const bufferTokens = this.observationConfig.bufferTokens ?? 5000;
      const minNewTokens = bufferTokens / 2;
      const newTokens = await this.tokenCounter.countMessagesAsync(candidateMessages);

      if (
        candidateMessages.length === 0 ||
        (!opts.skipMinimumTokenCheck && newTokens < minNewTokens) ||
        !this.isNewerThanLastObservation(candidateMessages, record)
      ) {
        setBufferingState(false);
        return { buffered: false, record };
      }

      // Seal candidates before the observer runs.
      // If a beforeBuffer callback is provided (processor path), it handles sealing + persistence.
      // Otherwise, seal automatically so external consumers don't need to deal with it.
      if (opts.beforeBuffer) {
        await opts.beforeBuffer(candidateMessages);
      } else if (opts.messages) {
        this.sealMessagesForBuffering(candidateMessages);
      }

      // Generate cycle ID
      const cycleId = `buffer-obs-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`;
      const startedAt = new Date().toISOString();

      const startMarker = createBufferingStartMarker({
        cycleId,
        operationType: 'observation',
        tokensToBuffer: newTokens,
        recordId: record.id,
        threadId,
        threadIds: [threadId],
        config: this.getObservationMarkerConfig(),
      });
      await this.persistMarkerToStorage(startMarker, threadId, record.resourceId ?? undefined, {
        notAfter: new Date(startedAt),
        preferMessages: candidateMessages,
      });

      // Emit buffering start marker without letting the stream writer create a separate data-only DB message.
      const writer = opts.writer;
      if (writer) {
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        void writer.custom({ ...startMarker, transient: true }).catch(() => {});
      }

      // Record the chunk as soon as it's persisted, before the op's post-persist work
      // (indexing, thread title). Activation doesn't wait for this op in the async band, so
      // it may already have reset the token boundary (or a later op taken it). Only the op that
      // still owns the boundary moves it, here and at its start; otherwise its pre-activation
      // token count would stall the next buffer trigger. The check and the in-memory write run
      // before any await, so an activation reset can't slip between them, and its queued
      // storage reset lands after this op's queued write.
      let chunkRecorded = false;
      const bufferedBoundary = Math.max(currentTokens, newTokens);
      const recordBufferedChunk = async () => {
        if (chunkRecorded) return;
        chunkRecorded = true;
        const ownsBoundary = BufferingCoordinator.ownsObservationBoundary(bufferKey, boundaryOwner);
        if (ownsBoundary) BufferingCoordinator.setObservationBoundary(bufferKey, bufferedBoundary, boundaryOwner);
        await runOMFlagWrite(lockKey, () =>
          this.storage.setBufferingObservationFlag(record.id, false, ownsBoundary ? bufferedBoundary : undefined),
        ).catch(() => {});
        flagCleared = true;
        const stillOwnsBoundary =
          ownsBoundary && BufferingCoordinator.ownsObservationBoundary(bufferKey, boundaryOwner);
        setBufferingState(false, stillOwnsBoundary ? bufferedBoundary : undefined);

        // Update lastBufferedAtTime in-memory cache so subsequent buffer() calls filter correctly
        BufferingCoordinator.lastBufferedAtTime.set(bufferKey, this.getMaxMessageTimestamp(candidateMessages));
        releaseChunkWrite();
      };

      // Call the observer via strategy pattern, firing config-level hooks
      // around the cycle — fire-and-forget callers never see this result.
      const result = await this.runBufferedObservationCycle(
        { threadId, resourceId: record.resourceId ?? resourceId, trigger: 'async-buffer' },
        () =>
          ObservationStrategy.create(this, {
            record,
            threadId,
            resourceId: record.resourceId ?? undefined,
            messages: candidateMessages,
            cycleId,
            startedAt,
            writer,
            agent: opts.agent,
            sendSignal: opts.sendSignal,
            sendStateSignal: opts.sendStateSignal,
            requestContext,
            currentModel: opts.currentModel,
            observabilityContext,
            trigger: 'async-buffer',
            onBufferedChunkPersisted: recordBufferedChunk,
          }).run(),
      );

      if (!result?.observed) {
        return { buffered: false, record };
      }

      if (isOmReproCaptureEnabled()) {
        writeObserverExchangeReproCapture({
          threadId,
          resourceId: record.resourceId ?? undefined,
          label: `buffer-${cycleId}`,
          observerExchange: this.observer.lastExchange,
          details: {
            cycleId,
            startedAt,
            buffered: true,
            candidateMessageIds: candidateMessages.map(message => message.id),
            candidateMessageCount: candidateMessages.length,
            pendingTokens: currentTokens,
            newTokens,
          },
        });
      }

      await recordBufferedChunk();

      const updatedRecord = (await this.storage.getObservationalMemory(record.threadId, record.resourceId)) ?? record;
      return { buffered: true, record: updatedRecord };
    } catch (error) {
      omError('[OM] buffer() failed', error);
      return { buffered: false, record };
    } finally {
      releaseChunkWrite();
      unregisterOp(opRecordId, 'bufferingObservation');
      // A later call may already have registered itself behind this op; keep its entry.
      if (BufferingCoordinator.asyncBufferingOps.get(bufferKey) === opPromise) {
        BufferingCoordinator.asyncBufferingOps.delete(bufferKey);
      }
      resolveOp!();
      // Only clear the flag if the success path didn't already clear it (with token count)
      if (!flagCleared) {
        setBufferingState(false);
        await runOMFlagWrite(lockKey, () => this.storage.setBufferingObservationFlag(record.id, false)).catch(() => {});
      }
    }
  }

  /**
   * Activate buffered observation chunks by merging them into active observations.
   *
   * This is a pure storage operation — no LLM call. It reads buffered chunks from
   * the DB and swaps them into active observations via `storage.swapBufferedToActive()`.
   *
   * Call this after `buffer()` has created chunks, typically at the start of a new
   * turn or when `getStatus().canActivate` is true.
   *
   * @example
   * ```ts
   * const status = await om.getStatus({ threadId });
   * if (status.canActivate) {
   *   const result = await om.activate({ threadId });
   *   if (result.activated) {
   *     console.log('Activated', result.activatedMessageIds?.length, 'message observations');
   *   }
   * }
   * ```
   */
  /** @internal Used by ObservationStep. */
  async activate(opts: {
    abortSignal?: AbortSignal;
    threadId: string;
    resourceId?: string;
    /** When true, skip activation if pending tokens are below the observation threshold. */
    checkThreshold?: boolean;
    /** Messages to use for threshold check (in-memory). If omitted, loads from storage. */
    messages?: MastraDBMessage[];
    /**
     * Live pending message token count (e.g. from `getStatus()`), used to size the
     * activation. Falls back to the persisted pending count, which can lag behind
     * messages added since it was last written.
     */
    pendingTokens?: number;
    /** Pre-loaded record to skip the initial storage read. */
    record?: ObservationalMemoryRecord;
    /** Current actor model for provider-change activation checks. */
    currentModel?: ObservationModelContext;
    /** Stream writer for emitting activation markers to the UI. */
    writer?: ProcessorStreamWriter;
    /** MessageList for persisting activation markers on the last assistant message. */
    messageList?: MessageList;
  }): Promise<{
    activated: boolean;
    record: ObservationalMemoryRecord;
    activatedMessageIds?: string[];
  }> {
    opts.abortSignal?.throwIfAborted();
    const { threadId, resourceId } = opts;

    const record = opts.record ?? (await this.getOrCreateRecord(threadId, resourceId));

    // Reset stale lastBufferedBoundary at the start of a new turn.
    // If the stored boundary is far above the current context size, it's
    // leftover from a previous turn and would block future buffering triggers.
    if (this.buffering.isAsyncObservationEnabled()) {
      const lockKey = this.buffering.getLockKey(threadId, resourceId);
      const bufKey = this.buffering.getObservationBufferKey(lockKey);
      // This process's boundary can be ahead of the stored one: buffer() sets it in memory at once
      // and queues the write. Decide from the larger, as shouldTriggerAsyncObservation does.
      const boundary = Math.max(
        record.lastBufferedAtTokens ?? 0,
        BufferingCoordinator.lastBufferedBoundary.get(bufKey) ?? 0,
      );
      if (boundary > 0 && opts.messages) {
        const unobserved = this.getUnobservedMessages(opts.messages, record, {
          fallbackCursor: await this.getBoundaryCursor(record, opts.messages),
        });
        const currentContextTokens = this.tokenCounter.countMessages(unobserved);
        if (currentContextTokens < boundary * 0.5) {
          omDebug(
            `[OM:activate] resetting stale lastBufferedBoundary: boundary=${boundary}, currentContextTokens=${currentContextTokens}`,
          );
          BufferingCoordinator.setObservationBoundary(bufKey, 0);
          await runOMFlagWrite(lockKey, () => this.storage.setBufferingObservationFlag(record.id, false, 0), {
            abortSignal: opts.abortSignal,
          }).catch(() => {});
          opts.abortSignal?.throwIfAborted();
        }
      }
    }

    // Check for buffered chunks
    const chunks = getBufferedChunks(record);
    if (!chunks.length) {
      return { activated: false, record };
    }

    let activationTriggeredBy: 'threshold' | 'ttl' | 'provider_change' = 'threshold';
    let activationLastActivityAt: number | undefined;
    let activationActivateAfterIdle: number | undefined;
    let activateAfterIdleExpiredMs: number | undefined;
    let previousModel: string | undefined;
    let currentModel: string | undefined;
    let livePendingTokens = opts.pendingTokens;

    // Optional threshold guard — skip activation if pending tokens are below threshold
    if (opts.checkThreshold) {
      const thresholdMessages = opts.messages ?? (await this.loadMessagesFromStorage(threadId, resourceId, record));

      const activateAfterIdle = resolveActivationTTL(this.observationConfig.activateAfterIdle, opts.currentModel);
      const lastActivityAt = getLastActivityFromMessages(thresholdMessages);
      const ttlExpiredMs =
        activateAfterIdle !== undefined && lastActivityAt !== undefined ? Date.now() - lastActivityAt : undefined;
      const ttlExpired =
        ttlExpiredMs !== undefined && activateAfterIdle !== undefined && ttlExpiredMs >= activateAfterIdle;
      const actorModel = getCurrentModel(opts.currentModel);
      const lastModel = getLastModelFromMessages(thresholdMessages);
      const providerChanged =
        this.observationConfig.activateOnProviderChange === true && hasProviderChanged(actorModel, lastModel);

      if (providerChanged) {
        activationTriggeredBy = 'provider_change';
        previousModel = lastModel;
        currentModel = actorModel;
      } else if (ttlExpired) {
        activationTriggeredBy = 'ttl';
        activationLastActivityAt = lastActivityAt;
        activationActivateAfterIdle = activateAfterIdle;
        activateAfterIdleExpiredMs = ttlExpiredMs;
      } else {
        const status = await this.getStatus({ threadId, resourceId, record, messages: thresholdMessages });
        if (status.pendingTokens < status.threshold) {
          return { activated: false, record };
        }
        livePendingTokens ??= status.pendingTokens;
      }
    }

    // At or above blockAfter (and for direct API calls), wait (bounded) for an in-process buffer
    // op that may still append a chunk, so the chunk activates with the rest instead of the sync
    // pass that follows observing the same messages again. The wait covers the op's Observer call
    // and append, not its indexing or title work. This is about cost, not safety: storage keeps a
    // concurrently appended chunk and skips one the cursor already covers. So nothing waits in the
    // threshold→blockAfter band or for a TTL/provider-change activation (those run before the
    // step's model call), and after the timeout activation proceeds. An op in another process
    // can't be awaited; activate whatever chunks exist.
    const obsBufferKey = this.buffering.getObservationBufferKey(this.buffering.getLockKey(threadId, resourceId));
    const pendingChunkWrite = BufferingCoordinator.pendingChunkWrites.get(obsBufferKey);
    if (pendingChunkWrite) {
      const blockAfter = this.buffering.isAsyncObservationEnabled()
        ? this.getEffectiveObservationBlockAfter(record)
        : undefined;
      const threshold = calculateDynamicThreshold(
        this.getEffectiveMessageTokens(record),
        record.observationTokenCount ?? 0,
      );
      const inBand =
        livePendingTokens !== undefined &&
        blockAfter !== undefined &&
        livePendingTokens >= threshold &&
        livePendingTokens < blockAfter;
      if (activationTriggeredBy === 'threshold' && !inBand) {
        let timeoutId: ReturnType<typeof setTimeout> | undefined;
        try {
          await waitWithAbort(
            Promise.race([pendingChunkWrite, new Promise<void>(resolve => (timeoutId = setTimeout(resolve, 60_000)))]),
            opts.abortSignal,
          );
        } finally {
          clearTimeout(timeoutId);
        }
      }
    }

    // Re-fetch to get latest chunks after any completed buffering. Activation commits only to
    // the head generation: if a reflection retires the record between this read and the swap,
    // storage reports `retired` and nothing was activated, so re-read the head and retry.
    // Each attempt reads the head and swaps inside one queue slot, so in-process reflections and
    // appends can't interleave; storage still reports `retired` if another process retires it.
    const commitKey = this.buffering.getLockKey(threadId, resourceId);
    let freshRecord: ObservationalMemoryRecord | null = null;
    let freshChunks: BufferedObservationChunk[] = [];
    let activationResult: SwapBufferedToActiveResult | undefined;
    for (let attempt = 0; attempt <= MAX_ACTIVATION_RETIRED_RETRIES; attempt++) {
      const swapped = await runOMCommit(
        commitKey,
        async () => {
          const head = await this.storage.getObservationalMemory(record.threadId, record.resourceId);
          if (!head) return null;
          const chunks = getBufferedChunks(head);
          if (!chunks.length) return null;

          // Calculate activation parameters (use per-record override if set)
          const messageTokensThreshold = getMaxThreshold(this.getEffectiveMessageTokens(head));
          const bufferActivation = this.observationConfig.bufferActivation ?? 0.7;
          const activationRatio = resolveActivationRatio(bufferActivation, messageTokensThreshold);

          // Prefer the live pending count; the persisted one is written at the end of the
          // previous step and misses anything added since (e.g. a large tool-result batch).
          const totalChunkMessageTokens = chunks.reduce((sum, c) => sum + (c.messageTokens ?? 0), 0);
          const currentPendingTokens = livePendingTokens ?? (head.pendingMessageTokens || totalChunkMessageTokens);

          const blockAfter = this.getEffectiveObservationBlockAfter(head);
          const forceMaxActivation = !!(blockAfter && currentPendingTokens >= blockAfter);

          opts.abortSignal?.throwIfAborted();
          // Storage adapters decrement the persisted pending count during the swap. Keep
          // that base aligned with the live count used to select chunks so the returned
          // record reflects the unactivated tail rather than the previous step's count.
          if (head.pendingMessageTokens !== currentPendingTokens) {
            await this.storage.setPendingMessageTokens(head.id, currentPendingTokens);
          }

          // Perform the swap
          opts.abortSignal?.throwIfAborted();
          const result = await this.storage.swapBufferedToActive({
            id: head.id,
            activationRatio,
            messageTokensThreshold,
            currentPendingTokens,
            forceMaxActivation,
            bufferedChunks: chunks,
          });
          return { head, chunks, result };
        },
        { abortSignal: opts.abortSignal },
      );
      if (!swapped) {
        return { activated: false, record };
      }
      freshRecord = swapped.head;
      freshChunks = swapped.chunks;
      activationResult = swapped.result;
      if (!activationResult.retired) break;
      omDebug(`[OM:activate] record ${freshRecord.id} was retired by a reflection; retrying on the head`);
    }
    if (!freshRecord || !activationResult || activationResult.retired) {
      return { activated: false, record: (await this.getRecord(threadId, resourceId)) ?? record };
    }

    // Clear buffering flag
    const swappedRecordId = freshRecord.id;
    const flagCleanup = this.trackBackgroundWork(
      runOMFlagWrite(commitKey, () => this.storage.setBufferingObservationFlag(swappedRecordId, false)).catch(() => {}),
      commitKey,
    );
    await waitWithAbort(flagCleanup, opts.abortSignal).catch(() => {});
    unregisterOp(freshRecord.id, 'bufferingObservation');

    // Fetch updated record for marker emission
    const postSwapRecord = await this.storage.getObservationalMemory(record.threadId, record.resourceId);

    // Update thread metadata with the observation cursor and continuation hints from activated chunks.
    // The swap has already moved the record's boundary, so the cursor is saved even if the caller has
    // aborted: without it, messages in the boundary millisecond are skipped. The hints are not.
    const thread = await this.storage.getThreadById({ threadId });
    const aborted = opts.abortSignal?.aborted ?? false;
    if (thread) {
      // Get hints from the most recent activated chunk
      const activatedChunks = freshChunks.filter(c => activationResult.activatedCycleIds.includes(c.cycleId));
      const lastActivated = activatedChunks[activatedChunks.length - 1];
      if (lastActivated) {
        const chunkThreadTitle = lastActivated.threadTitle;
        const activatedCursor = this.getActivatedCursor(activatedChunks, postSwapRecord);
        const savedCursor = getThreadOMMetadata(thread.metadata)?.lastObservedMessageCursor;
        // A synchronous pass that finished since the swap has already saved a later position.
        const cursor =
          activatedCursor && savedCursor && savedCursor.createdAt > activatedCursor.createdAt
            ? undefined
            : mergeObservedMessageCursor(activatedCursor, savedCursor);
        const newMetadata = setThreadOMMetadata(thread.metadata, {
          ...(aborted
            ? {}
            : {
                suggestedResponse: lastActivated.suggestedContinuation,
                currentTask: lastActivated.currentTask,
                threadTitle: chunkThreadTitle,
              }),
          ...(cursor ? { lastObservedMessageCursor: cursor } : {}),
        });
        const newTitle = aborted ? undefined : resolveThreadTitleUpdate(thread, chunkThreadTitle);
        const shouldUpdateThreadTitle = newTitle !== undefined;
        await this.storage.patchThread({
          id: threadId,
          ...(shouldUpdateThreadTitle ? { title: newTitle } : {}),
          metadata: newMetadata,
        });
        if (cursor && postSwapRecord) this.rememberBoundaryCursor(postSwapRecord, cursor);
      }
    }

    opts.abortSignal?.throwIfAborted();
    // Emit activation markers for UI feedback — one per activated cycleId
    if (opts.writer && postSwapRecord && activationResult.activatedCycleIds.length > 0) {
      const perChunkMap = new Map(activationResult.perChunk?.map(c => [c.cycleId, c]));
      for (const cycleId of activationResult.activatedCycleIds) {
        const chunkData = perChunkMap.get(cycleId);
        const activationMarker = createActivationMarker({
          cycleId,
          operationType: 'observation',
          chunksActivated: 1,
          tokensActivated: chunkData?.messageTokens ?? activationResult.messageTokensActivated,
          observationTokens: chunkData?.observationTokens ?? activationResult.observationTokensActivated,
          messagesActivated: chunkData?.messageCount ?? activationResult.messagesActivated,
          recordId: postSwapRecord.id,
          threadId: postSwapRecord.threadId ?? record.threadId ?? '',
          generationCount: postSwapRecord.generationCount ?? 0,
          observations: chunkData?.observations ?? activationResult.observations,
          triggeredBy: activationTriggeredBy,
          lastActivityAt: activationLastActivityAt,
          ttlExpiredMs: activateAfterIdleExpiredMs,
          previousModel,
          currentModel,
          config: {
            ...this.getObservationMarkerConfig(),
            activateAfterIdle:
              activationActivateAfterIdle ?? getMarkerActivationTTL(this.observationConfig.activateAfterIdle),
          },
        });
        // Stream OM lifecycle markers as transient so the OutputWriter does not persist standalone data-only messages; OM persists the durable marker explicitly.
        void opts.writer.custom({ ...activationMarker, transient: true }).catch(() => {});
        await this.persistMarkerToMessage(
          activationMarker,
          opts.messageList,
          record.threadId ?? '',
          record.resourceId ?? undefined,
          opts.abortSignal,
        );
      }
    }

    const updatedRecord = await this.getOrCreateRecord(threadId, resourceId);
    return {
      activated: true,
      record: updatedRecord,
      activatedMessageIds: activationResult.activatedMessageIds,
    };
  }

  /**
   * Compose config-level hooks with optional per-call hooks and bind context to
   * config-level callbacks. The configured policy applies unless a background
   * path explicitly requests non-blocking invocation.
   *
   * @internal
   */
  composeHooks(
    callHooks: ObserveLifecycleHooks | undefined,
    context: ObserveHookContext,
    execution: 'configured' | 'non-blocking' = 'configured',
  ): ObserveLifecycleHooks | undefined {
    const configHooks = this.hooks;
    if (!configHooks) return callHooks;
    if (!callHooks && !Object.keys(configHooks).length) return undefined;

    const shouldAwaitConfig = execution === 'configured' && this.hookExecution === 'await';
    const invokeConfigHook = async (name: keyof ObserveLifecycleHooks, arg: unknown) => {
      const hook = configHooks[name] as ((arg?: unknown) => void | Promise<void>) | undefined;
      if (!hook) return;
      if (shouldAwaitConfig) {
        await hook(arg);
        return;
      }

      const logHookFailure = (error: unknown) =>
        omDebug(
          `[OM:hooks] config-level ${name} hook failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      try {
        const result = hook(arg);
        if (result && typeof result.then === 'function') {
          void result.then(undefined, logHookFailure);
        }
      } catch (error) {
        logHookFailure(error);
      }
    };

    return {
      onObservationStart: async () => {
        await invokeConfigHook('onObservationStart', context);
        await callHooks?.onObservationStart?.();
      },
      onObservationEnd: async result => {
        await invokeConfigHook('onObservationEnd', { ...context, ...result });
        await callHooks?.onObservationEnd?.(result);
      },
      onReflectionStart: async () => {
        await invokeConfigHook('onReflectionStart', context);
        await callHooks?.onReflectionStart?.();
      },
      onReflectionEnd: async result => {
        await invokeConfigHook('onReflectionEnd', { ...context, ...result });
        await callHooks?.onReflectionEnd?.(result);
      },
    };
  }

  /**
   * Run one buffered observation cycle, firing config-level hooks around it.
   * Shared by both async-buffer lanes — buffer() and
   * runAsyncBufferedObservation() — whose fire-and-forget callers never see
   * the strategy result. The async-buffer strategy swallows failures
   * (rethrowOnFailure=false) and surfaces them on the result instead, so the
   * end hook reports `error` for failed cycles even though nothing throws.
   */
  private async runBufferedObservationCycle(
    context: ObserveHookContext,
    run: () => Promise<ObservationRunResult>,
  ): Promise<ObservationRunResult | undefined> {
    const hooks = this.composeHooks(undefined, context, 'non-blocking');
    let runResult: ObservationRunResult | undefined;
    let runError: Error | undefined;
    let lifecycleError: unknown;
    try {
      await hooks?.onObservationStart?.();
      runResult = await run();
      return runResult;
    } catch (error) {
      lifecycleError = error;
      runError = error instanceof Error ? error : new Error(String(error));
      throw error;
    } finally {
      try {
        await hooks?.onObservationEnd?.({
          usage: runResult?.usage,
          error: runError ?? runResult?.error,
          ...(runResult?.providerMetadata ? { providerMetadata: runResult.providerMetadata } : {}),
        });
      } catch (endHookError) {
        if (lifecycleError === undefined) throw endHookError;
        omDebug(
          `[OM:hooks] async-buffer onObservationEnd hook failed after cycle failure: ${endHookError instanceof Error ? endHookError.message : String(endHookError)}`,
        );
      }
    }
  }

  /**
   * Manually trigger observation.
   *
   * When `messages` is provided, those are used directly (filtered for unobserved)
   * instead of reading from storage. This allows external systems (e.g., opencode)
   * to pass conversation messages without duplicating them into Mastra's DB.
   *
   * Returns a result indicating whether observation and/or reflection occurred,
   * along with the updated record.
   */
  async observe(opts: {
    abortSignal?: AbortSignal;
    threadId: string;
    resourceId?: string;
    messages?: MastraDBMessage[];
    /** Live MessageList for the in-flight turn — lets markers land on the pending assistant message. */
    messageList?: MessageList;
    hooks?: ObserveLifecycleHooks;
    /** Which pipeline path initiated this cycle; defaults to 'manual'. */
    trigger?: ObserveTrigger;
    /**
     * Observe even when unobserved tokens are below the observation threshold.
     * Applies to this call only; nothing is written to the record's config.
     */
    force?: boolean;
    agent?: ProcessorContext['agent'];
    sendSignal?: ProcessorContext['sendSignal'];
    sendStateSignal?: ProcessorContext['sendStateSignal'];
    requestContext?: RequestContext;
    /** The actor model of the step that triggered this cycle; `'auto'` picks the memory model from it. */
    currentModel?: ObservationModelContext;
    writer?: ProcessorStreamWriter;
    observabilityContext?: ObservabilityContext;
  }): Promise<{
    observed: boolean;
    reflected: boolean;
    record: ObservationalMemoryRecord;
  }> {
    const { threadId, resourceId, messages, requestContext } = opts;
    const lockKey = this.buffering.getLockKey(threadId, resourceId);
    const trigger = opts.trigger ?? 'manual';
    const hooks = this.composeHooks(opts.hooks, { threadId, resourceId, trigger });
    const reflectionHooks = hooks
      ? { onReflectionStart: hooks.onReflectionStart, onReflectionEnd: hooks.onReflectionEnd }
      : undefined;

    let observed = false;
    let observationUsage: ObserveHookUsage | undefined;
    let observationProviderMetadata: ProviderMetadata | undefined;
    let observationError: Error | undefined;
    let lifecycleError: unknown;
    let observationStarted = false;
    let generationBefore = -1;
    let recordInsideLock!: ObservationalMemoryRecord;

    try {
      await this.withLock(
        lockKey,
        async () => {
          opts.abortSignal?.throwIfAborted();
          const freshRecord = await this.getOrCreateRecord(threadId, resourceId);
          recordInsideLock = freshRecord;
          generationBefore = freshRecord.generationCount;

          // The load starts at the boundary millisecond, so stored messages need the same filter.
          const candidates = messages ?? (await this.loadMessagesFromStorage(threadId, resourceId, freshRecord));
          const unobservedMessages = this.getUnobservedMessages(candidates, freshRecord, {
            fallbackCursor: await this.getBoundaryCursor(freshRecord, candidates),
          });

          if (opts.force) {
            if (unobservedMessages.length === 0) return;
          } else if (
            !this.meetsObservationThreshold({
              record: freshRecord,
              unobservedTokens: await this.tokenCounter.countMessagesAsync(unobservedMessages),
            })
          ) {
            return;
          }

          observationStarted = true;
          await hooks?.onObservationStart?.();
          const result = await ObservationStrategy.create(this, {
            record: freshRecord,
            threadId,
            resourceId,
            messages: unobservedMessages,
            messageList: opts.messageList,
            abortSignal: opts.abortSignal,
            reflectionHooks,
            trigger,
            agent: opts.agent,
            sendSignal: opts.sendSignal,
            sendStateSignal: opts.sendStateSignal,
            requestContext,
            currentModel: opts.currentModel,
            writer: opts.writer,
            observabilityContext: opts.observabilityContext,
          }).run();
          observed = result.observed;
          observationUsage = result.usage;
          observationProviderMetadata = result.providerMetadata;
          // Strategies that swallow a failure under `failurePolicy: 'continue'`
          // return the error instead of throwing; hooks still need to see it.
          observationError = result.error;
        },
        opts.abortSignal,
      );
    } catch (error) {
      lifecycleError = error;
      observationError = error instanceof Error ? error : new Error(String(error));
    }

    if (observationStarted) {
      try {
        await hooks?.onObservationEnd?.({
          usage: observationUsage,
          error: observationError,
          ...(observationProviderMetadata ? { providerMetadata: observationProviderMetadata } : {}),
        });
      } catch (endHookError) {
        if (lifecycleError === undefined) throw endHookError;
        omDebug(
          `[OM:hooks] onObservationEnd hook failed after cycle failure: ${endHookError instanceof Error ? endHookError.message : String(endHookError)}`,
        );
      }
    }

    if (lifecycleError !== undefined) throw lifecycleError;

    // Fetch the latest record after lock release. It was already created inside
    // the lock, so a missing record here means the thread was deleted while this
    // cycle was running — fall back to the record the cycle actually used rather
    // than recreating a row for a thread that no longer exists.
    const record = (await this.getRecord(threadId, resourceId)) ?? recordInsideLock;
    const reflected = record.generationCount > generationBefore && generationBefore >= 0;

    return { observed, reflected, record };
  }

  /**
   * Manually trigger reflection with optional guidance prompt.
   *
   * @example
   * ```ts
   * // Trigger reflection with specific focus
   * await om.reflect(threadId, resourceId,
   *   "focus on the authentication implementation, only keep minimal details about UI styling"
   * );
   * ```
   */
  async reflect(
    threadId: string,
    resourceId?: string,
    prompt?: string,
    requestContext?: RequestContext,
    observabilityContext?: ObservabilityContext,
  ): Promise<{
    reflected: boolean;
    record: ObservationalMemoryRecord;
    usage?: ObserveHookUsage;
  }> {
    // A fixed snapshot: the reflection commit compares the stored record against the text the
    // Reflector read (some stores hand out live record references).
    const record = { ...(await this.getOrCreateRecord(threadId, resourceId)) };

    if (!record.activeObservations) {
      return { reflected: false, record, usage: undefined };
    }

    // LOCKING: same guard as the turn-driven path (reflector-runner maybeReflect).
    // An in-flight reflection in this process skips quietly; a flag left behind
    // by a dead process is stale — clear it and proceed.
    if (record.isReflecting) {
      if (isOpActiveInProcess(record.id, 'reflecting')) {
        omDebug(`[OM:reflect] isReflecting=true and active in this process, skipping`);
        return { reflected: false, record, usage: undefined };
      }
      omDebug(`[OM:reflect] isReflecting=true but NOT active in this process — stale flag from dead process, clearing`);
      await this.storage.setReflectingFlag(record.id, false);
    }

    await this.storage.setReflectingFlag(record.id, true);
    registerOp(record.id, 'reflecting');

    const hookContext: ObserveHookContext = { threadId, resourceId, trigger: 'manual' };
    const hooks = this.composeHooks(undefined, hookContext);
    let reflectionUsage: ObserveHookUsage | undefined;
    let reflectionProviderMetadata: ProviderMetadata | undefined;
    let reflectionError: Error | undefined;
    let lifecycleError: unknown;

    try {
      try {
        await hooks?.onReflectionStart?.();
      } catch (error) {
        lifecycleError = error;
        reflectionError = error instanceof Error ? error : new Error(String(error));
        throw error;
      }

      const thread = await this.storage.getThreadById({ threadId });
      const previousOmMetadata = getThreadOMMetadata(thread?.metadata);
      const priorExtractedValues = getPriorExtractedValues(previousOmMetadata, this.reflectionConfig.extractors);
      const reflectThreshold = getMaxThreshold(this.getEffectiveReflectionTokens(record));
      const reflectResult = await this.reflector.call(
        await applyTextTransform(this.hooks, 'beforeReflection', record.activeObservations, hookContext),
        prompt,
        undefined,
        reflectThreshold,
        undefined,
        undefined,
        undefined,
        requestContext,
        priorExtractedValues,
        observabilityContext,
        undefined,
      );
      reflectResult.observations = await applyTextTransform(
        this.hooks,
        'afterReflection',
        reflectResult.observations,
        hookContext,
      );
      const reflectionTokenCount = this.tokenCounter.countObservations(reflectResult.observations);

      const newRecordId = crypto.randomUUID();
      const committedRecord = await runOMCommit(
        this.buffering.getLockKey(threadId, resourceId),
        () =>
          this.storage.createReflectionGeneration({
            currentRecord: withDurableObservationCursor(record),
            reflection: reflectResult.observations,
            tokenCount: reflectionTokenCount,
            newRecordId,
          }),
        { priority: 'reflection' },
      );
      reflectionUsage = reflectResult.usage;
      reflectionProviderMetadata = reflectResult.providerMetadata;
      if (!isReflectionApplied(committedRecord, newRecordId, record.id)) {
        // Another writer retired or rewrote the record while the Reflector ran; nothing changed.
        omDebug(`[OM:reflect] manual reflection of ${record.id} not applied (head is ${committedRecord.id})`);
        const latestRecord = await this.getOrCreateRecord(threadId, resourceId);
        return { reflected: false, record: latestRecord, usage: reflectResult.usage };
      }

      if (reflectResult.extractedValues) {
        await this.storage.updateThreadMetadata({
          id: threadId,
          update: thread =>
            applyReflectionValuesToThreadMetadata(
              thread.metadata,
              this.reflectionConfig.extractors,
              reflectResult.extractedValues,
            ),
        });
      }

      const updatedRecord = await this.getOrCreateRecord(threadId, resourceId);
      reflectionUsage = reflectResult.usage;
      reflectionProviderMetadata = reflectResult.providerMetadata;
      return { reflected: true, record: updatedRecord, usage: reflectResult.usage };
    } catch (error) {
      reflectionError = error instanceof Error ? error : new Error(String(error));
      if (lifecycleError !== undefined) throw error;
      omError('[OM] reflect() failed', error);
      const latestRecord = await this.getOrCreateRecord(threadId, resourceId);
      return { reflected: false, record: latestRecord, usage: undefined };
    } finally {
      try {
        await this.storage.setReflectingFlag(record.id, false);
      } finally {
        unregisterOp(record.id, 'reflecting');
      }

      let endHookError: unknown;
      try {
        await hooks?.onReflectionEnd?.({
          usage: reflectionUsage,
          error: reflectionError,
          ...(reflectionProviderMetadata ? { providerMetadata: reflectionProviderMetadata } : {}),
        });
      } catch (error) {
        endHookError = error;
      }

      if (endHookError !== undefined) {
        if (lifecycleError === undefined) throw endHookError;
        omDebug(
          `[OM:hooks] onReflectionEnd hook failed after cycle failure: ${endHookError instanceof Error ? endHookError.message : String(endHookError)}`,
        );
      }
    }
  }

  /**
   * Get current observations for a thread/resource
   */
  async getObservations(threadId: string, resourceId?: string): Promise<string | undefined> {
    const ids = await this.getStorageIds(threadId, resourceId);
    const record = await this.storage.getObservationalMemory(ids.threadId, ids.resourceId);
    return record?.activeObservations;
  }

  /**
   * Get current record for a thread/resource
   */
  async getRecord(threadId: string, resourceId?: string): Promise<ObservationalMemoryRecord | null> {
    const ids = await this.getStorageIds(threadId, resourceId);
    return this.storage.getObservationalMemory(ids.threadId, ids.resourceId);
  }

  /**
   * Update per-record config overrides for observation and/or reflection thresholds.
   * The provided config is deep-merged into the record's `_overrides` key,
   * so you only need to specify the fields you want to change.
   *
   * Overrides that violate buffering invariants (e.g. messageTokens below
   * bufferTokens) are silently ignored at read time — the helpers fall back
   * to the instance-level config.
   *
   * @example
   * ```ts
   * await om.updateRecordConfig('thread-1', undefined, {
   *   observation: { messageTokens: 2000 },
   *   reflection: { observationTokens: 8000 },
   * });
   * ```
   */
  async updateRecordConfig(
    threadId: string,
    resourceId: string | undefined,
    config: Record<string, unknown>,
  ): Promise<void> {
    const ids = await this.getStorageIds(threadId, resourceId);
    // Read the head inside the slot, so an in-process rollover can't retire it before the write.
    await runOMCommit(this.buffering.getLockKey(threadId, resourceId), async () => {
      const record = await this.storage.getObservationalMemory(ids.threadId, ids.resourceId);
      if (!record) {
        throw new Error(`No observational memory record found for thread ${ids.threadId}`);
      }
      // Write under _overrides so getEffectiveMessageTokens / getEffectiveReflectionTokens
      // pick up the override values, distinct from the initial config snapshot.
      await this.storage.updateObservationalMemoryConfig({
        id: record.id,
        config: { _overrides: config },
      });
    });
  }

  /**
   * Get observation history (previous generations)
   */
  async getHistory(
    threadId: string,
    resourceId?: string,
    limit?: number,
    options?: ObservationalMemoryHistoryOptions,
  ): Promise<ObservationalMemoryRecord[]> {
    const ids = await this.getStorageIds(threadId, resourceId);
    return this.storage.getObservationalMemoryHistory(ids.threadId, ids.resourceId, limit, options);
  }

  /**
   * Clear all memory for a specific thread/resource, including the observation markers and cursor
   * stored on its threads, so their messages are sent to the model again.
   */
  async clear(threadId: string, resourceId?: string): Promise<void> {
    const ids = await this.getStorageIds(threadId, resourceId);
    await this.storage.clearObservationalMemory(ids.threadId, ids.resourceId);
    // Clean up static maps to prevent memory leaks
    this.buffering.cleanupStaticMaps(ids.threadId ?? ids.resourceId, ids.resourceId);

    if (ids.threadId) {
      await removeThreadObservationState(this.storage, ids.threadId);
      return;
    }
    const { threads } = await this.storage.listThreads({ filter: { resourceId: ids.resourceId }, perPage: false });
    for (const thread of threads) {
      // Branches have a record of their own, which this clear leaves in place.
      if (parseThreadBranchMetadata(thread)) continue;
      await removeThreadObservationState(this.storage, thread.id);
    }
  }

  /**
   * Get the underlying storage adapter
   */
  getStorage(): MemoryStorage {
    return this.storage;
  }

  /**
   * Get the owning Memory instance when available.
   */
  getMemory(): Memory | undefined {
    return this.memory;
  }

  /**
   * Get the token counter
   */
  getTokenCounter(): TokenCounter {
    return this.tokenCounter;
  }

  /**
   * Get current observation configuration
   */
  getObservationConfig(): ResolvedObservationConfig {
    return this.observationConfig;
  }

  /**
   * Get current reflection configuration
   */
  getReflectionConfig(): ResolvedReflectionConfig {
    return this.reflectionConfig;
  }

  /**
   * Get the message history instance for marker persistence.
   */
  getMessageHistory(): MessageHistory {
    return this.messageHistory;
  }

  /**
   * Get whether thread IDs should be obscured in observations.
   */
  getObscureThreadIds(): boolean {
    return this.shouldObscureThreadIds;
  }

  /**
   * Begin a new observation turn — the high-level API for managing the
   * observe/buffer/activate/reflect lifecycle across agentic loop steps.
   *
   * @example
   * ```ts
   * const turn = om.beginTurn({ threadId, resourceId, messageList });
   * await turn.start(memory);
   *
   * const step0 = turn.step(0);
   * const ctx = await step0.prepare();
   * // ... agent generates ...
   *
   * await turn.end();
   * ```
   */
  beginTurn(opts: {
    abortSignal?: AbortSignal;
    threadId: string;
    resourceId?: string;
    messageList: MessageList;
    agent?: ProcessorContext['agent'];
    sendSignal?: ProcessorContext['sendSignal'];
    sendStateSignal?: ProcessorContext['sendStateSignal'];
    observabilityContext?: ObservabilityContext;
    hooks?: ObservationTurnHooks;
  }): ObservationTurn {
    return new ObservationTurn({
      om: this,
      abortSignal: opts.abortSignal,
      threadId: opts.threadId,
      resourceId: opts.resourceId,
      messageList: opts.messageList,
      agent: opts.agent,
      sendSignal: opts.sendSignal,
      sendStateSignal: opts.sendStateSignal,
      observabilityContext: opts.observabilityContext,
      hooks: opts.hooks,
    });
  }
}
