import type { AgentConfig, MastraDBMessage } from '@mastra/core/agent';
import type { MastraModelConfig, WidenModelId } from '@mastra/core/llm';
import type { Mastra } from '@mastra/core/mastra';
import type { ObservationalMemoryModelSettings } from '@mastra/core/memory';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { InputProcessorOrWorkflow, ProcessorContext, ProcessorStreamWriter } from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type { MemoryStorage } from '@mastra/core/storage';
import type { ProviderMetadata } from '@mastra/core/stream';
import type { Memory } from '../../index';
import type { Extractor } from './extractor';
import type { ModelByInputTokens } from './model-by-input-tokens';

/**
 * Threshold can be a simple number or a dynamic range.
 *
 * Simple form:
 * ```ts
 * messageTokens: 10_000
 * ```
 *
 * Range form (dynamic threshold based on observation space):
 * ```ts
 * messageTokens: { min: 8_000, max: 15_000 }
 * ```
 */
export type ThresholdRange = {
  /** Minimum threshold (used when observations are full) */
  min: number;
  /** Maximum threshold (used when observations have room) */
  max: number;
};

/**
 * Model settings for Observer/Reflector agents.
 * Re-exported from @mastra/core/memory for convenience.
 */
export type ModelSettings = ObservationalMemoryModelSettings;

/**
 * Google-specific provider options
 */
export interface GoogleProviderOptions {
  thinkingConfig?: {
    thinkingBudget?: number;
    thinkingLevel?: 'minimal' | 'low' | 'medium' | 'high';
    includeThoughts?: boolean;
  };
  [key: string]: any;
}

/**
 * Provider-specific options for model configuration.
 * Compatible with core's ProviderOptions type.
 */
export interface ProviderOptions {
  google?: GoogleProviderOptions;
  [key: string]: Record<string, any> | undefined;
}

export type ActivationTTLValue = number | string | 'auto' | false;

/**
 * Per-provider idle activation TTLs, e.g. `{ default: 'auto', anthropic: '1h' }`.
 * Keys match the actor model's provider before the first `.`, case-insensitively.
 */
export type ActivationTTLByProvider = {
  default?: ActivationTTLValue;
  [provider: string]: ActivationTTLValue | undefined;
};

export type ActivationTTL = ActivationTTLValue | ActivationTTLByProvider;
export type ResolvedActivationTTL = number | 'auto';

/**
 * Parsed form of {@link ActivationTTLByProvider}. Provider keys are lowercased.
 * A provider value of `false` disables idle activation for that provider.
 * @internal
 */
export interface ParsedActivationTTLMap {
  default?: ResolvedActivationTTL;
  providers: Record<string, ResolvedActivationTTL | false>;
}

/**
 * Configuration for the observation step (Observer agent).
 */
export type ObservationalMemoryModel = 'auto' | Exclude<AgentConfig['model'], undefined> | ModelByInputTokens;

/**
 * `ObservationalMemoryModel` with model-id literals widened to `string`. Read config model
 * fields into this before combining them (`??`, ternaries) — see `WidenModelId` in core.
 */
export type WidenedObservationalMemoryModel = WidenModelId<ObservationalMemoryModel>;

/**
 * Controls which continuation-hint sections OM asks the Observer and Reflector to emit.
 *
 * Pass `false` to disable both, or an object to disable them individually. Agents that
 * drive their own control flow generally want `suggestedResponse: false` so memory does
 * not compete with the agent for what to say next.
 *
 * @default true
 */
export type ContinuationHintsConfig =
  | boolean
  | {
      /** Emit the `<current-task>` section. @default true */
      currentTask?: boolean;
      /** Emit the `<suggested-response>` section. @default true */
      suggestedResponse?: boolean;
    };

export interface ObservationConfig {
  /**
   * Model for the Observer agent.
   * `'auto'` prefers Gemini when `GOOGLE_GENERATIVE_AI_API_KEY` is configured,
   * then a low-cost model for the main model's provider when the main model's ID
   * is known (a model ID string, or a dynamic model labeled `{ model, id }`),
   * then the main model itself, and finally this package's default model.
   * A dynamic model function may also return `'auto'`.
   * Can also be a model ID string
   * (e.g., 'openai/gpt-4o'), a LanguageModel instance, a function that returns
   * either (for dynamic model selection), a `ModelByInputTokens` selector
   * (for token-tiered routing), or an array of ModelWithRetries for fallback support.
   *
   * Cannot be set if a top-level `model` is also provided on ObservationalMemoryConfig.
   *
   * @default 'auto'
   */
  model?: ObservationalMemoryModel;

  /** Number of retries after the initial Observer model call. @default 8 */
  maxRetries?: number;

  /** Terminal policy after Observer model retries are exhausted. @default 'abort' */
  failurePolicy?: 'abort' | 'continue';

  /**
   * Token count of unobserved messages that triggers observation.
   * When unobserved message tokens exceed this, the Observer is called.
   *
   * @default 30000
   */
  messageTokens?: number;

  /**
   * Model settings for the Observer agent.
   * @default { temperature: 0.3 } for models known to support temperature
   *
   * Note: The default `maxOutputTokens: 100_000` is only applied when using the built-in
   * default model selection or `ModelByInputTokens`.
   */
  modelSettings?: ModelSettings;

  /**
   * Provider-specific options.
   * @default { google: { thinkingConfig: { thinkingLevel: 'low' } } } (Gemini 2.x models get `thinkingBudget: 215` instead)
   */
  providerOptions?: ProviderOptions;

  /**
   * Maximum tokens per batch when observing multiple threads.
   * Threads are chunked into batches of this size and processed in parallel.
   * Lower values = more parallelism but more API calls.
   * Higher values = fewer API calls but less parallelism.
   *
   * @default 10000
   */
  maxTokensPerBatch?: number;

  /**
   * Token interval for async background observation buffering.
   * Can be an absolute token count (e.g. `5000`) or a fraction of `messageTokens`
   * (e.g. `0.25` = buffer every 25% of threshold).
   *
   * Observations run asynchronously in the background at this interval,
   * storing results in a buffer. When the main `messageTokens` threshold is reached,
   * buffered observations are activated instantly (no blocking LLM call).
   *
   * Set to `false` to explicitly disable async buffering.
   *
   * Must resolve to less than `messageTokens`.
   *
   * @default 0.2 (buffer every 20% of messageTokens)
   */
  bufferTokens?: number | false;

  /**
   * Whether to run background observation buffering when a turn ends and the agent becomes idle.
   *
   * This is separate from `bufferTokens`: `bufferTokens` controls step-time async buffering,
   * while `bufferOnIdle` controls end-of-turn buffering for short idle turns.
   *
   * @default false
   */
  bufferOnIdle?: boolean;

  /**
   * Observe pending messages and retry once when the model provider rejects a request for
   * exceeding its context window.
   *
   * A provider can count more tokens than OM's estimate (attachments, formatting, a smaller model
   * window), so a request can overflow before the observation threshold is reached. With this
   * enabled, OM activates buffered observations, observes everything still pending regardless of
   * the threshold, and retries the request with the smaller context.
   *
   * @default true
   */
  observeOnContextOverflow?: boolean;

  /**
   * Controls how many raw message tokens to retain after activation.
   *
   * - **Ratio (0 < value <= 1):** fraction of `messageTokens` to activate.
   *   The retention floor is `messageTokens * (1 - ratio)`.
   *   e.g. `0.8` with `messageTokens: 30000` → retain ~6000 tokens.
   *
   * - **Absolute (value >= 1000):** exact number of message tokens to retain.
   *   e.g. `3000` → always aim to keep ~3000 tokens of raw message history.
   *   Must be less than `messageTokens`.
   *
   * Values between 1 and 1000 are invalid.
   *
   * Requires `bufferTokens` to also be set.
   *
   * @default 0.8 (retain ~20% of messageTokens as raw messages)
   */
  bufferActivation?: number;

  /**
   * Time before buffered observations are force-activated after inactivity.
   * Accepts milliseconds as a number, a duration string like `"5m"` or `"1hr"`,
   * or `false` to disable top-level `activateAfterIdle` for observations.
   * If unset, top-level `activateAfterIdle` is used for observations.
   */
  activateAfterIdle?: ActivationTTL;

  /**
   * Force-activate buffered observations when the actor provider/model changes.
   * If unset, top-level `activateOnProviderChange` is used for observations.
   */
  activateOnProviderChange?: boolean;

  /**
   * Token threshold above which a blocking synchronous observation is allowed.
   * Between `messageTokens` and `blockAfter`, only async buffering/activation is
   * used: reaching the observation threshold without an activatable buffered chunk
   * triggers background buffering instead of a blocking observation. At or above
   * `blockAfter`, a synchronous observation runs if pending tokens still reach it
   * after buffered activation. Buffered activation is also allowed to overshoot
   * the retention target past this threshold.
   *
   * Accepts either:
   * - A multiplier (1 ≤ value < 100): multiplied by the record's effective `messageTokens`
   *   (per-record overrides included). e.g. `blockAfter: 1.5` with `messageTokens: 20_000` → blocks at 30,000.
   * - An absolute token count (≥ 100): must be greater than `messageTokens`.
   *
   * Only relevant when `bufferTokens` is set. Defaults to 1.2 when async buffering is enabled.
   */
  blockAfter?: number;

  /**
   * Optional token budget for observer context.
   * When set, "Previous Observations" is tail-truncated to preserve the most recent entries,
   * and pending buffered reflections replace the raw observations they summarized.
   * Set to `0` for full truncation (omit previous observations entirely), or `false` to disable.
   */
  previousObserverTokens?: number | false;

  /**
   * Custom instructions to append to the Observer's system prompt.
   * Use this to customize observation behavior for specific use cases.
   */
  instruction?: string;

  /** Input processors run on the Observer agent's model calls. None by default. */
  inputProcessors?: InputProcessorOrWorkflow[];

  /**
   * Which continuation-hint sections the Observer should emit.
   * Set `{ suggestedResponse: false }` when the agent owns its own control flow.
   *
   * @default true
   */
  continuationHints?: ContinuationHintsConfig;

  /**
   * Manage working memory through Observational Memory extraction.
   * When enabled alongside `workingMemory.enabled`, Memory supplies defaults that
   * disable main-agent working memory management and add the WorkingMemoryExtractor.
   * Set `workingMemory.agentManaged: true` to keep main-agent tools/instructions enabled.
   *
   * @default false
   */
  manageWorkingMemory?: boolean;

  /**
   * Additional values to extract from observer output. Built-in OM fields are registered automatically.
   * @experimental Extractors are experimental and may change in a future release.
   */
  extract?: Extractor<any>[];

  /**
   * Whether the Observer should suggest thread titles.
   * When enabled, the Observer will analyze conversation context and
   * suggest a short, descriptive title for the thread.
   *
   * @default false
   */
  threadTitle?: boolean;

  /**
   * Controls which attachment parts (image/file) are forwarded to the
   * Observer model alongside their placeholder text lines. The placeholder
   * line (e.g. `[Image #1: photo.png]`) is always emitted so the Observer
   * still knows an attachment existed.
   *
   * - `'auto'`: use the provider capabilities registry to decide.
   *   If the observer model supports attachments (multimodal input), they
   *   are forwarded; otherwise they are dropped. Falls back to `true` when
   *   no capabilities data is available for the model.
   * - `true`: forward all attachments.
   * - `false`: drop all attachments; placeholders remain visible.
   * - `string[]`: allowlist of mimeType patterns. Each entry is matched
   *   case-insensitively against the part's mimeType. Supports exact matches
   *   (`'application/pdf'`), wildcard subtypes (`'image/*'`), and bare `'*'`
   *   for everything. An empty array drops everything.
   *
   * Use this when the Observer model is text-only (e.g. some DeepSeek
   * endpoints) while the main agent uses a multimodal model. The same
   * filter applies to tool results that contain image or file parts.
   *
   * When omitted, images and PDFs are forwarded. Use `true` to explicitly
   * forward every attachment type.
   *
   * @default ['image/*', 'application/pdf']
   */
  observeAttachments?: 'auto' | boolean | string[];

  /**
   * Token counting for attachments (images and PDFs).
   *
   * Attachments for OpenAI, Anthropic and Google models are counted with the provider's
   * token-count endpoint (OpenAI `input_tokens`, Anthropic `count_tokens`, Gemini `countTokens`)
   * when a key is available. The key comes from `apiKeys`, else the key the main model calls its
   * provider with (models given as a Mastra model ID such as `'openai/gpt-5'`), else the
   * provider's env var. Without a key, or if the call fails or times out, attachments are
   * estimated locally. Models behind `mastra/` and `openrouter/`, and models with a custom `url` or
   * `<PROVIDER>_BASE_URL`, always use the local estimate.
   */
  tokenCounting?: {
    /** API keys for provider token-count endpoints. A key set here is used instead of the main model's key. */
    apiKeys?: {
      openai?: string;
      anthropic?: string;
      google?: string;
    };
  };

  /**
   * Whether assistant reasoning parts are sent to the Observer.
   *
   * The Observer sees reasoning labeled `assistant private thought:` to distinguish it
   * from user speech. Reasoning can also make up most of
   * the Observer's input on long tool-calling runs.
   *
   * Set to `false` to leave reasoning out of the Observer's input and out of
   * the context other threads of the same resource show to the agent.
   *
   * In v2 this option will be removed and reasoning will always be left out
   * of the Observer's input, as if it were set to `false`.
   *
   * @default true
   */
  observeReasoning?: boolean;
}

/**
 * Configuration for the reflection step (Reflector agent).
 */
export interface ReflectionConfig {
  /**
   * Model for the Reflector agent.
   * `'auto'` prefers Gemini when `GOOGLE_GENERATIVE_AI_API_KEY` is configured,
   * then a low-cost model for the main model's provider when the main model's ID
   * is known (a model ID string, or a dynamic model labeled `{ model, id }`),
   * then the main model itself, and finally this package's default model.
   * A dynamic model function may also return `'auto'`.
   * Can also be a model ID string
   * (e.g., 'openai/gpt-4o'), a LanguageModel instance, a function that returns
   * either (for dynamic model selection), a `ModelByInputTokens` selector
   * (for token-tiered routing), or an array of ModelWithRetries for fallback support.
   *
   * Cannot be set if a top-level `model` is also provided on ObservationalMemoryConfig.
   *
   * @default 'auto'
   */
  model?: ObservationalMemoryModel;

  /** Number of retries after the initial Reflector model call. @default 8 */
  maxRetries?: number;

  /** Terminal policy after Reflector model retries are exhausted. @default 'abort' */
  failurePolicy?: 'abort' | 'continue';

  /**
   * Token count of observations that triggers reflection.
   * When observation tokens exceed this, the Reflector is called to condense them.
   *
   * @default 40000
   */
  observationTokens?: number;

  /**
   * Model settings for the Reflector agent.
   * @default { temperature: 0 } for models known to support temperature
   *
   * Note: The default `maxOutputTokens: 100_000` is only applied when using the built-in
   * default model selection or `ModelByInputTokens`.
   */
  modelSettings?: ModelSettings;

  /**
   * Provider-specific options.
   * @default { google: { thinkingConfig: { thinkingLevel: 'low' } } } (Gemini 2.x models get `thinkingBudget: 1024` instead)
   */
  providerOptions?: ProviderOptions;

  /**
   * Token threshold above which synchronous reflection is used as a last resort.
   * Between `observationTokens` and `blockAfter`, only async buffering/activation
   * is used. Above `blockAfter`, a synchronous reflection runs when no buffered
   * reflection is ready to activate.
   *
   * Accepts either:
   * - A multiplier (1 ≤ value < 100): multiplied by `observationTokens`.
   *   e.g. `blockAfter: 1.5` with `observationTokens: 30_000` → blocks at 45,000.
   * - An absolute token count (≥ 100): must be greater than `observationTokens`.
   *
   * Only relevant when `bufferActivation` is set.
   * If not set, synchronous reflection is never used when async reflection is enabled.
   */
  blockAfter?: number;

  /**
   * Time before buffered reflections are force-activated after inactivity.
   * Accepts milliseconds as a number, a duration string like `"5m"` or `"1hr"`,
   * or `false` to disable idle activation for reflections.
   * Reflections do not inherit top-level `activateAfterIdle`; set this explicitly to enable.
   */
  activateAfterIdle?: ActivationTTL;

  /**
   * Force-activate buffered reflections when the actor provider/model changes.
   * Reflections do not inherit top-level `activateOnProviderChange`; set this explicitly to enable.
   */
  activateOnProviderChange?: boolean;

  /**
   * Ratio (0-1) controlling when async reflection buffering starts.
   * When observation tokens reach `observationTokens * bufferActivation`,
   * reflection runs in the background. On activation at the full threshold,
   * the buffered reflection replaces the line range it covers, preserving
   * any new observations appended after that range.
   *
   * Requires `observation.bufferTokens` to also be set.
   */
  bufferActivation?: number;

  /**
   * Custom instructions to append to the Reflector's system prompt.
   * Use this to customize reflection behavior for specific use cases.
   */
  instruction?: string;

  /** Input processors run on the Reflector agent's model calls. None by default. */
  inputProcessors?: InputProcessorOrWorkflow[];

  /**
   * Which continuation-hint sections the Reflector should emit.
   * Set `{ suggestedResponse: false }` when the agent owns its own control flow.
   *
   * @default true
   */
  continuationHints?: ContinuationHintsConfig;

  /**
   * Additional values to extract from reflector output. Built-in OM fields are registered automatically.
   * @experimental Extractors are experimental and may change in a future release.
   */
  extract?: Extractor<any>[];
}

/**
 * Result from Observer agent
 */
export interface ObserverResult {
  /** The extracted observations */
  observations: string;

  /** Suggested continuation for the Actor */
  suggestedContinuation?: string;

  /** Extracted values keyed by extractor slug */
  extractedValues?: Record<string, unknown>;

  /** Extractor failures keyed by extractor slug */
  extractionFailures?: Array<{ slug: string; error: string }>;
}

/**
 * Result from Reflector agent
 */
export interface ReflectorResult {
  /** The condensed observations */
  observations: string;

  /** Suggested continuation for the Actor */
  suggestedContinuation?: string;

  /** True if the output was detected as degenerate (repetition loop) and should be discarded/retried */
  degenerate?: boolean;

  /** Extracted values keyed by extractor slug */
  extractedValues?: Record<string, unknown>;

  /** Extractor failures keyed by extractor slug */
  extractionFailures?: Array<{ slug: string; error: string }>;
}

/**
 * Config snapshot included in observation markers for debugging.
 */
export interface ObservationMarkerConfig {
  messageTokens: number;
  observationTokens: number;
  scope: 'thread' | 'resource';
  activateAfterIdle?: ResolvedActivationTTL;
}

export interface ObservationModelContext {
  provider?: string;
  modelId?: string;
  providerOptions?: ProviderOptions;
  /** Exact effective actor model captured when the observation work was scheduled. */
  model?: Exclude<AgentConfig['model'], undefined>;
}

/**
 * Start marker inserted when observation begins.
 * Everything BEFORE this marker will be observed.
 *
 * If this marker exists without a corresponding `end` or `failed` marker,
 * observation is in progress.
 */
/** Type of OM operation - observation or reflection */
export type OmOperationType = 'observation' | 'reflection';

export interface DataOmObservationStartPart {
  type: 'data-om-observation-start';
  data: {
    /** Unique ID for this observation cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When observation started */
    startedAt: string;

    /** Tokens being observed in this batch */
    tokensToObserve: number;

    /** The OM record ID this observation belongs to */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** All thread IDs being observed in this batch (for resource-scoped) */
    threadIds: string[];

    /** Snapshot of config at observation time */
    config: ObservationMarkerConfig;
  };
}

/**
 * End marker inserted when observation completes successfully.
 * Parts BEFORE the corresponding `start` marker have been observed.
 */
export interface DataOmObservationEndPart {
  type: 'data-om-observation-end';
  data: {
    /** Unique ID for this observation cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When observation completed */
    completedAt: string;

    /** Duration in milliseconds */
    durationMs: number;

    /** Total tokens that were observed */
    tokensObserved: number;

    /** Resulting observation tokens after compression */
    observationTokens: number;

    /** The actual observations generated in this cycle */
    observations?: string;

    /** Current task extracted by the Observer */
    currentTask?: string;

    /** Suggested response extracted by the Observer */
    suggestedResponse?: string;

    /** Extracted values keyed by extractor slug */
    extractedValues?: Record<string, unknown>;

    /** Extractor failures keyed by extractor slug */
    extractionFailures?: Array<{ slug: string; error: string }>;

    /** The OM record ID */
    recordId: string;

    /** This thread's ID */
    threadId: string;
  };
}

/**
 * Failed marker inserted when observation fails.
 * Allows for retry logic and debugging.
 */
export interface DataOmObservationFailedPart {
  type: 'data-om-observation-failed';
  data: {
    /** Unique ID for this observation cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When observation failed */
    failedAt: string;

    /** Duration until failure in milliseconds */
    durationMs: number;

    /** Tokens that were attempted to observe */
    tokensAttempted: number;

    /** Error message */
    error: string;

    /** Resolved failure policy for this cycle. Treat a missing value as `'abort'` (markers written before this field existed). */
    failurePolicy?: 'abort' | 'continue';

    /** Machine-readable failure classification when the observer/provider call failed. */
    failureKind?: 'observer-model' | 'reflector-model';

    /** Set when this attempt failed but the runner is retrying the same cycle, so the failure is not final. */
    retrying?: true;

    /** The OM record ID */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** The buffered observations/reflection content (for UI expansion) */
    observations?: string;
  };
}

/**
 * Status update streamed during agent execution to provide real-time
 * observational memory state for UI feedback.
 *
 * Clients can calculate percentages from tokens/threshold pairs.
 *
 * @example
 * ```ts
 * // Message window usage
 * const msgPercent = status.windows.active.messages.tokens / status.windows.active.messages.threshold;
 *
 * // Post-activation estimate for message window
 * const postActivation = status.windows.active.messages.tokens - status.windows.buffered.observations.messageTokens;
 * ```
 */
export interface DataOmStatusPart {
  type: 'data-om-status';
  /** Stream to clients without persisting as a standalone data-only message. */
  transient?: boolean;
  data: {
    windows: {
      /** Active context windows — current token usage and thresholds */
      active: {
        /** Message window: unobserved message tokens vs threshold that triggers observation */
        messages: {
          tokens: number;
          threshold: number;
        };
        /** Observation window: observation tokens vs threshold that triggers reflection */
        observations: {
          tokens: number;
          threshold: number;
        };
      };
      /** Buffered content waiting to be activated */
      buffered: {
        /** Buffered observation chunks staged for activation */
        observations: {
          /** Number of chunks staged */
          chunks: number;
          /** Message tokens that will be cleared from context on activation */
          messageTokens: number;
          /** Projected message tokens that would be removed if activation happened now (based on bufferActivation ratio and chunk boundaries) */
          projectedMessageRemoval: number;
          /** Observation tokens that will be added on activation */
          observationTokens: number;
          /** Current state of observation buffering */
          status: 'idle' | 'running' | 'complete';
        };
        /** Buffered reflection waiting to be activated */
        reflection: {
          /** Observation tokens that were fed into the reflector (pre-compression) */
          inputObservationTokens: number;
          /** Observation tokens the reflection will produce on activation (post-compression) */
          observationTokens: number;
          /** Current state of reflection buffering */
          status: 'idle' | 'running' | 'complete';
        };
      };
    };
    /** The OM record ID */
    recordId: string;
    /** Thread ID */
    threadId: string;
    /** Step number in the agent loop */
    stepNumber: number;
    /** Current reflection generation count */
    generationCount: number;
  };
}

/**
 * Start marker inserted when async buffering begins.
 * Buffering runs in the background to pre-compute observations before the main threshold.
 */
export interface DataOmBufferingStartPart {
  type: 'data-om-buffering-start';
  data: {
    /** Unique ID for this buffering cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation being buffered: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When buffering started */
    startedAt: string;

    /** Tokens being buffered in this cycle */
    tokensToBuffer: number;

    /** The OM record ID this buffering belongs to */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** All thread IDs being buffered (for resource-scoped) */
    threadIds: string[];

    /** Snapshot of config at buffering time */
    config: ObservationMarkerConfig;
  };
}

/**
 * End marker inserted when async buffering completes successfully.
 * The buffered content is stored but not yet activated (visible to the main context).
 */
export interface DataOmBufferingEndPart {
  type: 'data-om-buffering-end';
  data: {
    /** Unique ID for this buffering cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation that was buffered: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When buffering completed */
    completedAt: string;

    /** Duration in milliseconds */
    durationMs: number;

    /** Total tokens that were buffered */
    tokensBuffered: number;

    /** Resulting observation/reflection tokens after compression */
    bufferedTokens: number;

    /** The OM record ID */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** The buffered observations/reflection content (for UI expansion) */
    observations?: string;

    /** Extracted values keyed by extractor slug */
    extractedValues?: Record<string, unknown>;

    /** Extractor failures keyed by extractor slug */
    extractionFailures?: Array<{ slug: string; error: string }>;
  };
}

/**
 * Failed marker inserted when async buffering fails.
 * The system will fall back to synchronous processing at threshold.
 */
export interface DataOmBufferingFailedPart {
  type: 'data-om-buffering-failed';
  data: {
    /** Unique ID for this buffering cycle - shared between start/end/failed markers */
    cycleId: string;

    /** Type of operation that failed: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When buffering failed */
    failedAt: string;

    /** Duration until failure in milliseconds */
    durationMs: number;

    /** Tokens that were attempted to buffer */
    tokensAttempted: number;

    /** Error message */
    error: string;

    /** Resolved failure policy for this cycle. Treat a missing value as `'abort'` (markers written before this field existed). */
    failurePolicy?: 'abort' | 'continue';

    /** Machine-readable failure classification when the observer/provider call failed. */
    failureKind?: 'observer-model' | 'reflector-model';

    /** The OM record ID */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** The buffered observations/reflection content (for UI expansion) */
    observations?: string;
  };
}

/**
 * Union of all buffering marker types.
 */
export type DataOmBufferingPart = DataOmBufferingStartPart | DataOmBufferingEndPart | DataOmBufferingFailedPart;

/**
 * Marker inserted when buffered observations are activated (moved to active context).
 * This is an instant operation that happens when the main threshold is reached.
 */
export interface DataOmActivationPart {
  type: 'data-om-activation';
  data: {
    /** Unique ID for this activation event */
    cycleId: string;

    /** Type of operation: 'observation' or 'reflection' */
    operationType: OmOperationType;

    /** When activation occurred */
    activatedAt: string;

    /** Number of buffered chunks that were activated */
    chunksActivated: number;

    /** Total tokens from messages that were activated */
    tokensActivated: number;

    /** Resulting observation tokens after activation */
    observationTokens: number;

    /** Number of messages that were observed via activation */
    messagesActivated: number;

    /** The OM record ID */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** Current reflection generation count */
    generationCount: number;

    /** Snapshot of config at activation time */
    config: ObservationMarkerConfig;

    /** The actual observations from activated chunks (for UI display) */
    observations?: string;

    /** Whether activation was triggered by threshold crossing, activateAfterIdle expiry, or a model/provider change */
    triggeredBy?: 'threshold' | 'ttl' | 'provider_change';

    /** Unix-ms timestamp of the last assistant message part used for TTL checks */
    lastActivityAt?: number;

    /** How long activateAfterIdle had been exceeded when activation fired */
    ttlExpiredMs?: number;

    /** Previous assistant model identifier that triggered activation, e.g. openai/gpt-4o */
    previousModel?: string;

    /** Current actor model identifier that triggered activation, e.g. anthropic/claude-3-7-sonnet */
    currentModel?: string;
  };
}

/**
 * Marker emitted when thread title is updated by the observer.
 */
export interface DataOmThreadUpdatePart {
  type: 'data-om-thread-update';
  data: {
    /** Unique ID for this observation cycle - shared with observation markers */
    cycleId: string;

    /** The thread ID that was updated */
    threadId: string;

    /** The previous thread title (undefined if thread had no title) */
    oldTitle?: string;

    /** The new thread title */
    newTitle: string;

    /** When this update occurred */
    timestamp: string;
  };
}

/**
 * Union of all observation marker types.
 */
export type DataOmObservationPart =
  | DataOmObservationStartPart
  | DataOmObservationEndPart
  | DataOmObservationFailedPart
  | DataOmStatusPart
  | DataOmThreadUpdatePart;

/**
 * Union of all OM data parts (observation, buffering, status, activation).
 */
export type DataOmPart = DataOmObservationPart | DataOmBufferingPart | DataOmActivationPart;

/**
 * @deprecated Use DataOmObservationStartPart and DataOmObservationEndPart instead.
 * Kept for backwards compatibility during migration.
 */
export interface DataOmObservedPart {
  type: 'data-om-observed';
  data: {
    /** When this observation occurred */
    observedAt: string;

    /** Total tokens observed across all threads in this batch */
    tokensObserved: number;

    /** Resulting observation tokens after compression */
    observationTokens: number;

    /** The OM record ID this observation belongs to */
    recordId: string;

    /** This thread's ID */
    threadId: string;

    /** All thread IDs that were observed in this batch (for resource-scoped) */
    threadIds: string[];

    /** Snapshot of config at observation time (for debugging) */
    config?: ObservationMarkerConfig;
  };
}

// ─── Types moved from observational-memory.ts ──────────────────────────────

/**
 * Debug event emitted when observation-related events occur.
 * Useful for understanding what the Observer is doing.
 */
export interface ObservationDebugEvent {
  type:
    | 'observation_triggered'
    | 'observation_complete'
    | 'reflection_triggered'
    | 'reflection_complete'
    | 'reflection_failed'
    | 'tokens_accumulated'
    | 'step_progress';
  timestamp: Date;
  threadId: string;
  resourceId: string;
  /** Messages that were sent to the Observer */
  messages?: Array<{ role: string; content: string }>;
  /** Token counts */
  pendingTokens?: number;
  sessionTokens?: number;
  totalPendingTokens?: number;
  threshold?: number;
  /** Input token count (for reflection events) */
  inputTokens?: number;
  /** Number of active observations (for reflection events) */
  activeObservationsLength?: number;
  /** Output token count after reflection */
  outputTokens?: number;
  /** The observations that were generated */
  observations?: string;
  /** Previous observations (before this event) */
  previousObservations?: string;
  /** Failure metadata for failed observation or reflection events */
  failurePolicy?: 'abort' | 'continue';
  failureKind?: 'observer-model' | 'reflector-model';
  error?: string;
  /** Observer's raw output */
  rawObserverOutput?: string;
  /** LLM usage from Observer/Reflector calls */
  usage?: {
    inputTokens?: number;
    outputTokens?: number;
    totalTokens?: number;
  };
  /** Step progress fields (for step_progress events) */
  stepNumber?: number;
  finishReason?: string;
  thresholdPercent?: number;
  willSave?: boolean;
  willObserve?: boolean;
}

/**
 * Configuration for ObservationalMemory
 */
export interface ObservationalMemoryConfig {
  /**
   * Storage adapter for persisting observations.
   * Must be a MemoryStorage instance (from MastraStorage.stores.memory).
   */
  storage: MemoryStorage;

  /** Active Memory instance, when Observational Memory is created by Memory. */
  memory?: Memory;

  /**
   * Append live relative-date cues after observations. Set false to omit the cues.
   * @default true
   */
  liveDateHints?: boolean;

  /**
   * Enable retrieval-mode observation group metadata.
   * When true, observation groups are treated as durable pointers to raw
   * message history and a `recall` tool is registered so the actor can
   * inspect raw messages behind a stored observation summary.
   *
   * Use `{ vector: true }` to also index emitted observation groups into the
   * configured vector store for semantic recall, and `scope` to limit recall
   * browsing to the current thread instead of the whole resource.
   *
   * Use `instructions` to append application-specific recall guidance after
   * Mastra's built-in retrieval instructions. The built-in instructions are
   * never replaced.
   *
   * @default false
   */
  retrieval?: boolean | { vector?: boolean; scope?: 'thread' | 'resource'; instructions?: string };

  /**
   * Optional callback used to index emitted observation groups for semantic retrieval.
   */
  onIndexObservations?: (observation: {
    text: string;
    groupId: string;
    range: string;
    threadId: string;
    resourceId: string;
    observedAt?: Date;
    recordId?: string;
  }) => Promise<void>;

  /**
   * Model for both Observer and Reflector agents.
   * Sets the model for both agents at once. Cannot be used together with
   * `observation.model` or `reflection.model` — an error will be thrown.
   * `'auto'` prefers Gemini when `GOOGLE_GENERATIVE_AI_API_KEY` is configured,
   * then a low-cost model for the main model's provider when the main model's ID
   * is known (a model ID string, or a dynamic model labeled `{ model, id }`),
   * then the main model itself, and finally this package's default model.
   * A dynamic model function may also return `'auto'`.
   *
   * @default 'auto'
   */
  model?: ObservationalMemoryModel;

  /**
   * Per-provider low-cost models for `'auto'`, replacing the built-in picks.
   * Keys are provider IDs, values are model IDs.
   *
   * @example { google: 'google/gemini-3.5-flash' }
   */
  autoModels?: Record<string, string>;

  /**
   * Whether the current request can authenticate with a provider. `'auto'` only prefers Gemini
   * when this returns `true` for `'google'`. Use this when credentials are scoped per request
   * (for example per tenant) rather than read from the server's environment.
   * Defaults to checking `GOOGLE_GENERATIVE_AI_API_KEY`.
   */
  canUseProvider?: (providerId: string, context: { requestContext?: RequestContext }) => boolean;

  /**
   * Resolves the model ID `'auto'` picks into a model. Use this when the main agent's models
   * come from your own resolver (custom credentials, gateways, or providers) so observer and
   * reflector calls use the same routing. Receives a concrete ID, never `'auto'`.
   * Defaults to the standard model router.
   */
  resolveModel?: (
    modelId: string,
    context: { requestContext?: RequestContext },
  ) => MastraModelConfig | Promise<MastraModelConfig>;

  /**
   * Observation step configuration.
   */
  observation?: ObservationConfig;

  /**
   * Reflection step configuration.
   */
  reflection?: ReflectionConfig;

  /**
   * Memory scope for observations.
   * - 'resource': Observations span all threads for a resource (cross-thread memory)
   * - 'thread': Observations are per-thread (default)
   *
   * @deprecated The `scope` option is deprecated. `'resource'` will be removed in a future release because it
   * works much worse than thread scope for prompt caching and agent understanding, leaving `'thread'` (already
   * the default) as the only scope. Omit this option to use thread scope. For cross-thread recall, enable
   * `retrieval`; for durable facts across threads, use resource-scoped working memory. A new Knowledge
   * primitive will replace resource scope.
   */
  scope?: 'resource' | 'thread';

  /**
   * Debug callback for observation events.
   * Called whenever observation-related events occur.
   * Useful for debugging and understanding the observation flow.
   */
  onDebugEvent?: (event: ObservationDebugEvent) => void;

  /**
   * Lifecycle hooks fired for every observation/reflection cycle: the manual
   * APIs (`observe()` / `reflect()`), turn-engine sync observation, and
   * fire-and-forget async buffering — the automatic paths that per-call
   * `observe()` hooks never see. Callbacks receive `threadId` / `resourceId`
   * / `trigger` context, plus `usage` and `providerMetadata` on cycle end,
   * so consumers can account for OM model economics without wrapping the
   * observer/reflector models in middleware.
   *
   * Failed async-buffer cycles never throw (fire-and-forget), so failures are
   * reported through the end hook's `error` field. An end hook may fire with
   * neither `usage` nor `error` when a cycle concludes without a model call.
   *
   * Also accepts transform hooks (`beforeObservation`, `afterObservation`,
   * `beforeReflection`, `afterReflection`) that can filter the messages sent
   * to the observer or rewrite observation/reflection text before it is
   * persisted. See {@link ObserveTransformHooks}.
   */
  hooks?: ObserveHooks;

  /**
   * Controls config-level hook execution for manual and turn-synchronous cycles.
   *
   * - `non-blocking` (default): hook promises are not awaited and failures are
   *   logged without failing the cycle.
   * - `await`: hooks are awaited in lifecycle order. A start-hook failure gates
   *   the model call, every started cycle receives exactly one paired end hook,
   *   and hook failures reject the synchronous/manual cycle after cleanup.
   *
   * Async-buffer cycles remain fire-and-forget under both modes. Their hooks
   * settle inside the tracked background operation, but failures are consumed
   * and logged rather than surfacing to the initiating caller.
   *
   * @default 'non-blocking'
   */
  hookExecution?: 'non-blocking' | 'await';

  obscureThreadIds?: boolean;

  /**
   * Share the token budget between messages and observations.
   * When true, the total budget = observation.messageTokens + reflection.observationTokens.
   * - Messages can use more space when observations are small
   * - Observations can use more space when messages are small
   *
   * This helps maximize context usage by allowing flexible allocation.
   *
   * @default false
   */
  shareTokenBudget?: boolean;

  /**
   * When true, inserts temporal-gap reminder markers before new user messages after
   * significant inactivity.
   *
   * @default false
   */
  temporalMarkers?: boolean;

  /**
   * Deliver the current task, suggested response and custom extractor values to the agent as a
   * state signal in the conversation, instead of as sections at the end of the system prompt.
   *
   * The Observer updates these values when it observes, and custom extractor values also when it buffers.
   * As system-prompt sections, each update changes the system prompt. As a state signal, an update leaves
   * the system prompt unchanged; it still changes when the observation log changes. Turn this on
   * when you use prompt caching. It becomes the only behavior in the next major version.
   *
   * Needs a memory thread. A state signal is saved to the thread, so read-only calls keep the values as
   * system-prompt sections and write nothing. `Memory.getContext()` also keeps returning them as sections.
   *
   * @default false
   */
  stateSignals?: boolean;

  /**
   * Time before buffered observations are force-activated after inactivity.
   * Accepts milliseconds as a number, a duration string like `"5m"` or `"1hr"`, `"auto"`,
   * or an object of per-provider TTLs like `{ default: 'auto', anthropic: '1h' }`.
   * When the gap between the current time and the last assistant message part's `createdAt`
   * exceeds this value, buffered observations activate regardless of whether the
   * token threshold has been reached.
   *
   * Reflections do not inherit this setting. Use `reflection.activateAfterIdle` to
   * opt reflections into idle activation.
   */
  activateAfterIdle?: ActivationTTL;

  /**
   * Force-activate buffered observations when the actor provider/model changes.
   * This helps flush prompt-cache-specific memory before switching to a different model.
   *
   * Reflections do not inherit this setting. Use `reflection.activateOnProviderChange`
   * to opt reflections into provider-change activation.
   */
  activateOnProviderChange?: boolean;

  /** @internal Parent Mastra instance for custom gateway model resolution. */
  mastra?: Mastra;
}

/**
 * Internal resolved config with all defaults applied.
 * Thresholds are stored as ThresholdRange internally for dynamic calculation,
 * even when user provides a simple number (converted based on shareTokenBudget).
 */
export interface ResolvedObservationConfig {
  model: ObservationalMemoryModel;
  maxRetries: number;
  failurePolicy: 'abort' | 'continue';
  /** Internal threshold - always stored as ThresholdRange for dynamic calculation */
  messageTokens: number | ThresholdRange;
  /** Whether shared token budget is enabled */
  shareTokenBudget: boolean;
  /** Model settings - merged with user config and defaults */
  modelSettings: ModelSettings;
  providerOptions: ProviderOptions;
  maxTokensPerBatch: number;
  /** Token interval for async background observation buffering (resolved from config) */
  bufferTokens?: number;
  /** Whether to buffer unobserved messages at the end of an idle turn */
  bufferOnIdle: boolean;
  /** Whether to observe pending messages and retry when the provider rejects a request for exceeding its context window */
  observeOnContextOverflow: boolean;
  /** Ratio of buffered observations to activate (0-1 float) */
  bufferActivation?: number;
  /** Time in milliseconds, or auto provider-aware TTL, before buffered observations are force-activated based on the last assistant message part timestamp */
  activateAfterIdle?: ResolvedActivationTTL | ParsedActivationTTLMap;
  /** Force-activate buffered observations when the actor model/provider changes */
  activateOnProviderChange?: boolean;
  /** Token threshold above which synchronous observation is forced */
  blockAfter?: number;
  /** Optional token budget for observer context optimization (0 = full truncation, false = disabled) */
  previousObserverTokens?: number | false;
  /** Custom instructions to append to the Observer's system prompt */
  instruction?: string;
  /** Input processors run on the Observer agent's model calls */
  inputProcessors?: InputProcessorOrWorkflow[];
  /** Whether the Observer should suggest thread titles */
  threadTitle?: boolean;
  /** Filter for attachment parts forwarded to the Observer model */
  observeAttachments: 'auto' | boolean | string[];
  /** Whether assistant reasoning parts are sent to the Observer */
  observeReasoning: boolean;
  /** Resolved observer extractors, including enabled built-ins and user extractors */
  extractors: Extractor<any>[];
}

export interface ResolvedReflectionConfig {
  model: ObservationalMemoryModel;
  maxRetries: number;
  failurePolicy: 'abort' | 'continue';
  /** Internal threshold - always stored as ThresholdRange for dynamic calculation */
  observationTokens: number | ThresholdRange;
  /** Whether shared token budget is enabled */
  shareTokenBudget: boolean;
  /** Model settings - merged with user config and defaults */
  modelSettings: ModelSettings;
  providerOptions: ProviderOptions;
  /** Ratio (0-1) controlling when async reflection buffering starts */
  bufferActivation?: number;
  /** Time in milliseconds, or auto provider-aware TTL, before buffered reflections are force-activated based on the last assistant message part timestamp */
  activateAfterIdle?: ResolvedActivationTTL | ParsedActivationTTLMap;
  /** Force-activate buffered reflections when the actor model/provider changes */
  activateOnProviderChange?: boolean;
  /** Token threshold above which synchronous reflection is forced */
  blockAfter?: number;
  /** Custom instructions to append to the Reflector's system prompt */
  instruction?: string;
  /** Input processors run on the Reflector agent's model calls */
  inputProcessors?: InputProcessorOrWorkflow[];
  /** Resolved reflector extractors, including enabled built-ins and user extractors */
  extractors: Extractor<any>[];
}

export interface ObserveHookUsage {
  inputTokens?: number;
  outputTokens?: number;
  totalTokens?: number;
}

/**
 * Which pipeline path INITIATED the observation/reflection cycle a hook fires
 * for — not whether the cycle itself ran synchronously:
 * - 'manual': direct API calls (`observe()`, `reflect()`).
 * - 'turn-sync': the observation turn engine's synchronous lane, including
 *   reflections it initiates (even when those buffer asynchronously).
 * - 'async-buffer': the buffered-observation lane (`buffer()` /
 *   `triggerAsyncBuffering`), whether awaited or fire-and-forget.
 */
export type ObserveTrigger = 'manual' | 'turn-sync' | 'async-buffer';

/**
 * Call context passed to config-level `ObserveHooks` callbacks. Config-level
 * hooks are shared across all threads/resources of an ObservationalMemory
 * instance, so every invocation carries the identifiers of the cycle it fires
 * for. Per-call `observe()` hooks do not receive these fields — the caller
 * already knows its own thread.
 */
export interface ObserveHookContext {
  threadId?: string;
  resourceId?: string;
  trigger?: ObserveTrigger;
}

/**
 * Transform hooks that intercept the data flowing through an observation or
 * reflection cycle. Unlike lifecycle hooks they are always awaited (regardless
 * of `hookExecution`) because the pipeline cannot continue until the transform
 * settles. Returning `undefined` passes the payload through unchanged (useful
 * for logging or syncing to external systems); returning an object replaces
 * it. A thrown error fails the cycle so untransformed data is never persisted;
 * on async-buffer paths the failure surfaces via the matching end hook's
 * `error` field. Config-level only.
 */
export interface ObserveTransformHooks {
  /**
   * Runs before the observer model sees the unobserved messages. Return
   * `{ messages }` to filter or redact them. Returning an empty array skips
   * the observer model call for this cycle; the original messages are still
   * marked as observed.
   */
  beforeObservation?: (
    input: { messages: MastraDBMessage[] } & ObserveHookContext,
  ) => void | { messages: MastraDBMessage[] } | Promise<void | { messages: MastraDBMessage[] }>;
  /**
   * Runs on the observer's parsed observation text before it is merged into
   * the record. Return `{ observations }` to replace it.
   */
  afterObservation?: (
    input: { observations: string } & ObserveHookContext,
  ) => void | { observations: string } | Promise<void | { observations: string }>;
  /**
   * Runs on the observation text about to be compressed by the reflector.
   * Return `{ observations }` to replace what the reflector sees.
   */
  beforeReflection?: (
    input: { observations: string } & ObserveHookContext,
  ) => void | { observations: string } | Promise<void | { observations: string }>;
  /**
   * Runs on the reflector's parsed output before it is persisted as the new
   * generation (or buffered reflection). Return `{ observations }` to replace it.
   */
  afterReflection?: (
    input: { observations: string } & ObserveHookContext,
  ) => void | { observations: string } | Promise<void | { observations: string }>;
}

export interface ObserveHooks extends ObserveLifecycleHooks, ObserveTransformHooks {}

/**
 * Telemetry-style hooks fired around observation/reflection cycles. These are
 * the hooks accepted per call by `observe({ hooks })`.
 */
export interface ObserveLifecycleHooks {
  onObservationStart?: (info?: ObserveHookContext) => void | Promise<void>;
  /**
   * Fires when an observation cycle ends. `providerMetadata` carries the OM
   * observer model call's full provider metadata (e.g. AI Gateway cost and
   * generation id under `providerMetadata.gateway`); it is undefined when the
   * provider emits none. For batched resource-scoped observations it reflects
   * the last batch that emitted provider metadata (per-call values are not
   * summed/merged). The `ObserveHookContext` fields are populated for
   * config-level hooks only.
   */
  onObservationEnd?: (
    result: { usage?: ObserveHookUsage; error?: Error; providerMetadata?: ProviderMetadata } & ObserveHookContext,
  ) => void | Promise<void>;
  onReflectionStart?: (info?: ObserveHookContext) => void | Promise<void>;
  /**
   * Fires when a reflection cycle ends. `providerMetadata` carries the OM
   * reflector model call's full provider metadata; it is undefined when the
   * provider emits none. Across retry attempts `usage` is summed but
   * `providerMetadata` reflects the last attempt that emitted it (per-call
   * values are not merged). The `ObserveHookContext` fields are populated for
   * config-level hooks only.
   */
  onReflectionEnd?: (
    result: { usage?: ObserveHookUsage; error?: Error; providerMetadata?: ProviderMetadata } & ObserveHookContext,
  ) => void | Promise<void>;
}
