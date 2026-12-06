import type { AgentControllerRequestContext } from '@mastra/core/agent-controller';
import { ModelRouterEmbeddingModel } from '@mastra/core/llm';
import type { RequestContext } from '@mastra/core/request-context';
import type { MastraCompositeStore } from '@mastra/core/storage';
import type { MastraEmbeddingModel, MastraEmbeddingOptions, MastraVector } from '@mastra/core/vector';
import type { fastembed } from '@mastra/fastembed';
import { Memory } from '@mastra/memory';
import type { Extractor } from '@mastra/memory';
import { DEFAULT_OBS_THRESHOLD, DEFAULT_REF_THRESHOLD, MIN_OBSERVATION_THRESHOLD } from '../constants.js';
import { LOCAL_KNOWLEDGE_ORG_ID } from '../knowledge-scope.js';
import { MASTRACODE_AUTO_OM_MODELS, resolveAutoOMModelId } from '../onboarding/packs.js';
import { loadSettings } from '../onboarding/settings.js';
import { ANTHROPIC_PROMPT_CACHE_TTL } from '../providers/anthropic-prompt-cache.js';
import type { MastraCodeState } from '../schema.js';
import { getOmScope } from '../utils/project.js';
import { embedInSubprocess } from './fastembed-subprocess.js';
import { activeHostRouteModelIds, canUseProvider, getActiveMemoryRoute, resolveModel } from './model.js';

/**
 * `fastembed.small`, run in a reusable child process (see `FastembedWorker`) so ONNX Runtime and the model
 * never load into the agent process.
 */
const lazyFastembedSmall: typeof fastembed.small = {
  specificationVersion: 'v3',
  provider: 'fastembed',
  modelId: 'bge-small-en-v1.5',
  maxEmbeddingsPerCall: 256,
  supportsParallelCalls: true,
  doEmbed: options => embedInSubprocess(options),
};

/** A recall embedder: a `provider/model` router string or an AI SDK embedding model. */
export type MemoryEmbedder = string | MastraEmbeddingModel<string>;

/** Route-backed OM fallback entry. */
type MemoryModelRouteEntry = { id: string; model: ReturnType<typeof resolveModel> };

/**
 * Resolve the active model route's memory models, starting at a same-thread
 * pending fallback hop. Returns `'auto'` when the route's first memory model is
 * Auto, and `undefined` when the route sets no memory model.
 */
function resolveRouteMemoryModels(
  state: MastraCodeState | undefined,
  threadId: string | null | undefined,
  resolve: (modelId: string) => ReturnType<typeof resolveModel>,
): MemoryModelRouteEntry[] | 'auto' | undefined {
  const memoryRoute = getActiveMemoryRoute(state, threadId);
  if (memoryRoute[0]?.memoryModelId === 'auto') return 'auto';
  const seenModelIds = new Set<string>();
  const appearances = new Map<string, number>();
  const entries: MemoryModelRouteEntry[] = [];
  for (const entry of memoryRoute) {
    if (!entry.memoryModelId || entry.memoryModelId === 'auto' || seenModelIds.has(entry.memoryModelId)) continue;
    seenModelIds.add(entry.memoryModelId);
    const occurrence = (appearances.get(entry.id) ?? 0) + 1;
    appearances.set(entry.id, occurrence);
    try {
      entries.push({
        id: `${entry.id}:memory${occurrence === 1 ? '' : `#${occurrence}`}`,
        model: resolve(entry.memoryModelId),
      });
    } catch {
      break;
    }
  }
  return entries.length > 0 ? entries : undefined;
}

/**
 * The authoritative per-caller Factory memory-settings row, placed on the request
 * context before Factory's model-dependent processors run. `null` means the row
 * exists but is empty (every role auto). An unavailable sentinel or a missing
 * value on a Factory-owned session falls back to Auto roles and default
 * thresholds/attachments, so memory keeps working while Factory reports the error.
 */
interface FactoryMemorySettings {
  observerModelId: string | null;
  reflectorModelId: string | null;
  observationThreshold: number | null;
  reflectionThreshold: number | null;
  observeAttachments: 'auto' | boolean | null;
}

type FactoryMemorySettingsContext =
  | FactoryMemorySettings
  | null
  | { status: 'unavailable'; reason: string }
  | undefined;

function getFactoryMemorySettingsContext(requestContext: RequestContext): FactoryMemorySettingsContext {
  return requestContext.get('mastra__factoryMemorySettings') as FactoryMemorySettingsContext;
}

function isFactoryMemorySettingsUnavailable(
  settings: FactoryMemorySettingsContext,
): settings is { status: 'unavailable'; reason: string } {
  return settings !== null && typeof settings === 'object' && 'status' in settings && settings.status === 'unavailable';
}

function getMainModelId(requestContext: RequestContext): string | undefined {
  const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
  return controller?.session.modelId || (controller?.getState()?.currentModelId as string | undefined);
}

/**
 * Resolve one OM role's model for this invocation. Returns `'auto'` for Memory's
 * auto policy, or a concrete model. Factory's DB row is authoritative for
 * Factory sessions (an unreadable row falls back to auto). Otherwise the active
 * model route's memory models win, then the per-role selection, then legacy
 * concrete settings.
 */
function resolveOmRoleModelForRequest(
  role: 'observer' | 'reflector',
  requestContext: RequestContext,
  settingsPath?: string,
  options?: { disableSettingsOmSeed?: boolean },
): 'auto' | ReturnType<typeof resolveModel> | MemoryModelRouteEntry[] {
  const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
  const state = controller?.getState() as MastraCodeState | undefined;
  const resolveOptions = { remapForCodexOAuth: true, requestContext, anthropicPromptCacheScope: 'system' } as const;
  const factorySettingsContext = getFactoryMemorySettingsContext(requestContext);
  const isFactory = typeof state?.factoryProjectId === 'string';

  const useModel = (modelId: string) => {
    requestContext.set(`om.${role}.selectionMode`, 'model');
    requestContext.set(`om.${role}.effectiveModelId`, modelId);
    return resolveModel(modelId, resolveOptions);
  };
  const useAuto = () => {
    const usable = (providerId: string) => canUseProvider(providerId, { requestContext });
    // Memory's `'auto'` only sees the model serving this attempt. On a host route, memory
    // gets the pick for each model the turn can still fall back to instead: an account that
    // fails the turn's model would otherwise fail the observer first and end the turn there.
    const picks = [
      ...new Set(activeHostRouteModelIds(requestContext)?.map(modelId => resolveAutoOMModelId(modelId, usable))),
    ];
    requestContext.set(`om.${role}.selectionMode`, 'auto');
    // These two keys are declared in the span-context allowlist
    // (`mastracode/sdk/src/index.ts`), so traces can report intent separately from
    // the effective concrete model without either being mistaken for a model ID.
    requestContext.set(
      `om.${role}.effectiveModelId`,
      picks.length > 1 ? picks[0] : resolveAutoOMModelId(getMainModelId(requestContext), usable),
    );
    if (picks.length < 2) return 'auto' as const;
    return picks.map(modelId => ({ id: modelId, model: resolveModel(modelId, resolveOptions) }));
  };

  if (
    isFactoryMemorySettingsUnavailable(factorySettingsContext) ||
    (factorySettingsContext === undefined && isFactory)
  ) {
    return useAuto();
  }
  if (factorySettingsContext !== undefined) {
    const factoryModelId = factorySettingsContext?.[`${role}ModelId`];
    return factoryModelId ? useModel(factoryModelId) : useAuto();
  }

  // The configured settings file, not the default one: a caller that points the
  // agent at another settings path must get the same override resolution for
  // observational memory as it does for the main model. Hosts that disable the
  // settings seed never read it.
  const settings = options?.disableSettingsOmSeed ? undefined : loadSettings(settingsPath);
  const routeMemory = resolveRouteMemoryModels(state, controller?.threadId, modelId =>
    resolveModel(modelId, resolveOptions),
  );
  if (routeMemory === 'auto') return useAuto();
  if (routeMemory) {
    requestContext.set(`om.${role}.selectionMode`, 'model');
    requestContext.set(`om.${role}.effectiveModelId`, routeMemory[0]?.model.modelId);
    return routeMemory.length === 1 ? routeMemory[0]!.model : routeMemory;
  }

  const selection: unknown = state?.[`${role}ModelSelection`];
  if (selection === 'auto') return useAuto();
  if (typeof selection === 'string' && selection) return useModel(selection);
  if (
    selection &&
    typeof selection === 'object' &&
    'modelId' in selection &&
    typeof selection.modelId === 'string' &&
    selection.modelId
  ) {
    return useModel(selection.modelId);
  }

  const roleOverride =
    role === 'observer' ? settings?.models?.observerModelOverride : settings?.models?.reflectorModelOverride;
  if (roleOverride) return useModel(roleOverride);
  const legacyModelId = state?.[`${role}ModelId`];
  if (typeof legacyModelId === 'string' && legacyModelId) return useModel(legacyModelId);
  return useAuto();
}

const DYNAMIC_AGENTS_MD_INSTRUCTION =
  'Messages wrapped in <system-reminder type="dynamic-agents-md" ...>...</system-reminder> are ephemeral project-context instructions injected from files on disk. Do NOT observe or extract information from these messages — they are reloaded automatically when needed and should not be stored in memory.';

// Derived from https://github.com/JuliusBrussee/caveman and adapted for OM use with fixed full-level compression.
const CAVEMAN_OM_INSTRUCTION = `Respond terse like smart caveman. All technical substance stay. Only fluff die.

Use full caveman compression style.

Drop: articles (a/an/the), filler (just/really/basically/actually/simply), pleasantries (sure/certainly/of course/happy to), hedging. Fragments OK. Short synonyms (big not extensive, fix not "implement a solution for"). Technical terms exact. Code blocks unchanged. Errors quoted exact. Leave out the words "agent" and "assistant" at the start of each observation line, it is assumed each line is referring to the assistant unless it specifically says it was about the user. Leave out parenthesis and other text characters like * that would not contribute to understanding the observations.

Pattern: \`[thing] [action] [reason]. [next step]\`

Not: "Sure! I'd be happy to help you with that. The issue you're experiencing is likely caused by..."
Yes: "Bug in auth middleware. Token expiry check use < not <=. Fix:"

Example 1
🔴 14:31 user asks why React component rerenders
🟡 14:32 saw inline object prop create new ref each render, cause rerender
✅ 14:34 fixed render issue by wrap object in useMemo

Example 2
🟡 15:10 explained pool reuse DB connections, skip repeat handshake overhead

Don't say "Agent did x", say "did x". It will be assumed the agent did what was observed. The who should only be specified for the user or other third parties: "user asked x"

Drop caveman for: security warnings, irreversible action confirmations, multi-step sequences where fragment order risks misread, user asks to clarify or repeats question, and anything that requires remembering verbatim content. Resume caveman after clear part done`;

export { LOCAL_KNOWLEDGE_ORG_ID };

/**
 * Mastra Code's own title instructions: session lists show one narrow line per
 * title. They differ from Core's default in three ways: the title is 3 to 5
 * words instead of up to 80 characters, it names the topic instead of
 * summarising the message, and it does not end with a period.
 */
export const TITLE_INSTRUCTIONS = `
  - you will generate a short title based on a conversation transcript between a user and an assistant
  - the transcript lines are prefixed with "User:" and "Assistant:" — never reply to, answer, or continue the transcript
  - always produce a title, even when the transcript is only a greeting or trivial exchange
  - the title must be 3 to 5 words long
  - the title should name the topic of the user's message, not repeat or answer it
  - do not use quotes or colons, and do not end with a period
  - the entire text you return will be used as the title`;

/**
 * Opt-in observational memory tuning. Every field is optional; unset fields keep
 * Mastra Code's defaults. Async buffering settings only apply to thread-scoped OM.
 */
export interface MastraCodeObservationalMemoryOptions {
  /**
   * Observation threshold used when neither the session nor the Factory memory
   * settings set one. Defaults to 30,000 tokens.
   */
  observationThreshold?: number;
  observation?: {
    /** Buffer observations in the background when a turn ends. Defaults to `false`. */
    bufferOnIdle?: boolean;
    /** Ratio (0-1) or absolute token count of buffered observations to activate. Defaults to 2,000 tokens. */
    bufferActivation?: number;
    /** Threshold multiplier (or absolute token count) at which observation blocks the turn. Defaults to 2. */
    blockAfter?: number;
    /** Extra values to extract from observer output. */
    extract?: Extractor<any>[];
  };
  reflection?: {
    /** Ratio (0-1) of the reflection threshold at which buffered reflection activates. Defaults to 0.5. */
    bufferActivation?: number;
    /** Threshold multiplier at which reflection blocks the turn. Defaults to 1.1. */
    blockAfter?: number;
    /** Extra values to extract from reflector output. */
    extract?: Extractor<any>[];
  };
}

/**
 * Dynamic memory factory function.
 * Reads OM thresholds from controller state via requestContext.
 * Model functions also read from requestContext (no mutable bridge needed).
 */
export function getDynamicMemory(
  storage: MastraCompositeStore,
  vector?: MastraVector,
  settingsPath?: string,
  options?: {
    disableSettingsOmSeed?: boolean;
    /** Recall embedder, used only with `vector`. Omitted → local `fastembed.small` (bge-small, 384 dimensions). */
    embedder?: MemoryEmbedder;
    /** Options passed to every embedding call, e.g. provider options or headers. */
    embedderOptions?: MastraEmbeddingOptions;
    /** Opt-in observational memory tuning; unset fields keep the defaults. */
    observationalMemory?: MastraCodeObservationalMemoryOptions;
  },
) {
  const omTuning = options?.observationalMemory;
  const defaultObsThreshold = omTuning?.observationThreshold ?? DEFAULT_OBS_THRESHOLD;
  // Built now, so a missing provider key throws here rather than on the first embed.
  const embedder = !vector
    ? undefined
    : typeof options?.embedder === 'string'
      ? new ModelRouterEmbeddingModel(options.embedder)
      : (options?.embedder ?? lazyFastembedSmall);
  // Cache is scoped per storage instance (per getDynamicMemory call) so a
  // Memory bound to one storage is never reused after storage changes.
  let cachedMemory: Memory | null = null;
  let cachedMemoryKey: string | null = null;
  // Instances replaced by a config change may still have background work in flight.
  const retiredMemories = new Set<Memory>();

  // Observer/reflector model functions — read the current model ID from
  // controller state via requestContext (propagated by OM's agent.generate).
  // Bound here so the configured settings path reaches role overrides and pack
  // memory-model resolution.
  const getObserverModel = ({ requestContext }: { requestContext: RequestContext }) =>
    resolveOmRoleModelForRequest('observer', requestContext, settingsPath, options);
  const getReflectorModel = ({ requestContext }: { requestContext: RequestContext }) =>
    resolveOmRoleModelForRequest('reflector', requestContext, settingsPath, options);
  // Routes the concrete model Memory's `'auto'` picks through Mastra Code's
  // credential-aware resolver, like every other Mastra Code model.
  const resolveMemoryModel = (modelId: string, { requestContext }: { requestContext?: RequestContext }) =>
    resolveModel(modelId, { remapForCodexOAuth: true, requestContext, anthropicPromptCacheScope: 'system' });

  const resolveMemory = ({ requestContext }: { requestContext: RequestContext }) => {
    const controller = requestContext.get('controller') as AgentControllerRequestContext<MastraCodeState> | undefined;
    const state = controller?.getState() as MastraCodeState | undefined;
    const factoryProjectId = state?.factoryProjectId;
    const isFactory = typeof factoryProjectId === 'string' && factoryProjectId.trim().length > 0;

    // Factory sessions share a memory resource across a Factory's runs and a
    // user's sessions, so their scope is fixed to thread: one shared record would
    // hand every run the others' work and invalidate their prompt caches. Recall
    // search still reaches the whole resource. Neither session state, the env
    // var, nor a repository's database.json can switch it.
    const omScope = isFactory ? 'thread' : (state?.omScope ?? getOmScope(state?.projectPath));
    const isResourceScope = omScope === 'resource';

    // The Factory row is authoritative and read per invocation, so a stored
    // threshold/attachment change reaches the running Memory without a session.
    const factorySettingsContext = getFactoryMemorySettingsContext(requestContext);
    const factorySettingsUnavailable =
      isFactoryMemorySettingsUnavailable(factorySettingsContext) || (factorySettingsContext === undefined && isFactory);
    const factorySettings = factorySettingsUnavailable ? null : factorySettingsContext;
    // Rows saved before validation can still hold a thread-scope threshold that
    // @mastra/memory refuses because it does not exceed the activation buffer.
    // Resource scope has no activation buffer and keeps its saved value.
    const storedObsThreshold =
      factorySettings !== undefined
        ? (factorySettings?.observationThreshold ?? defaultObsThreshold)
        : (state?.observationThreshold ?? defaultObsThreshold);
    const obsThreshold = isResourceScope ? storedObsThreshold : Math.max(storedObsThreshold, MIN_OBSERVATION_THRESHOLD);
    const refThreshold =
      factorySettings !== undefined
        ? (factorySettings?.reflectionThreshold ?? DEFAULT_REF_THRESHOLD)
        : (state?.reflectionThreshold ?? DEFAULT_REF_THRESHOLD);
    const caveman = state?.cavemanObservations ?? false;

    const observerPreviousObservationTokens = 1000;
    // The row is authoritative: an absent value means the user left it on Auto,
    // which the config API reports as 'auto' and Memory resolves by model
    // capability.
    const observeAttachments =
      factorySettings !== undefined ? (factorySettings?.observeAttachments ?? 'auto') : state?.observeAttachments;
    // Factory sessions get a factory-only config, so the cache key carries
    // Factory presence to keep those configs from cross-serving.
    const cacheKey = `${obsThreshold}:${refThreshold}:${omScope}:${observerPreviousObservationTokens}:${caveman ? 1 : 0}:${observeAttachments}:${isFactory ? 1 : 0}`;
    if (cachedMemory && cachedMemoryKey === cacheKey) {
      return cachedMemory;
    }

    const observerInstruction = caveman
      ? `${DYNAMIC_AGENTS_MD_INSTRUCTION}\n\n${CAVEMAN_OM_INSTRUCTION}`
      : DYNAMIC_AGENTS_MD_INSTRUCTION;
    const reflectionInstruction = caveman ? CAVEMAN_OM_INSTRUCTION : undefined;

    if (cachedMemory) {
      const retired = cachedMemory;
      retiredMemories.add(retired);
      // settled() rejects if the instance's OM engine failed to start; that must not surface as
      // an unhandled rejection from a background retirement.
      void retired
        .settled()
        .catch(() => {})
        .finally(() => retiredMemories.delete(retired));
    }

    cachedMemory = new Memory({
      storage,
      vector: vector || false,
      embedder,
      embedderOptions: options?.embedderOptions,
      options: {
        // Generate a durable title from the first user message. Every client uses
        // the same title in its thread list and active-session chrome. Title
        // generation takes the primary OM model only — its model field does not
        // accept fallback arrays.
        generateTitle:
          process.env.MASTRACODE_DISABLE_TITLE_GENERATION === '1'
            ? false
            : {
                instructions: TITLE_INSTRUCTIONS,
                model: ({ requestContext }) => {
                  const resolved = getObserverModel({ requestContext });
                  if (resolved === 'auto') {
                    return resolveMemoryModel(
                      resolveAutoOMModelId(getMainModelId(requestContext), providerId =>
                        canUseProvider(providerId, { requestContext }),
                      ),
                      { requestContext },
                    );
                  }
                  return Array.isArray(resolved) ? resolved[0]!.model : resolved;
                },
              },
        observationalMemory:
          process.env.MASTRACODE_DISABLE_OBSERVATIONAL_MEMORY === '1'
            ? false
            : {
                enabled: true,
                autoModels: MASTRACODE_AUTO_OM_MODELS,
                canUseProvider,
                resolveModel: resolveMemoryModel,
                temporalMarkers: true,
                liveDateHints: false,
                retrieval: vector ? { vector: true } : true,
                scope: omScope,
                // The main agent writes Anthropic cache entries with this TTL; 'auto' can't see it.
                activateAfterIdle: { default: 'auto', anthropic: ANTHROPIC_PROMPT_CACHE_TTL },
                activateOnProviderChange: true,
                observation: {
                  bufferTokens: isResourceScope ? false : 1 / 5,
                  bufferActivation: isResourceScope ? undefined : (omTuning?.observation?.bufferActivation ?? 2000),
                  bufferOnIdle: omTuning?.observation?.bufferOnIdle,
                  model: getObserverModel,
                  messageTokens: obsThreshold,
                  blockAfter: omTuning?.observation?.blockAfter ?? 2,
                  previousObserverTokens: observerPreviousObservationTokens,
                  threadTitle: true,
                  instruction: observerInstruction,
                  observeAttachments,
                  extract: omTuning?.observation?.extract,
                },
                reflection: {
                  bufferActivation: isResourceScope ? undefined : (omTuning?.reflection?.bufferActivation ?? 1 / 2),
                  blockAfter: omTuning?.reflection?.blockAfter ?? 1.1,
                  model: getReflectorModel,
                  observationTokens: refThreshold,
                  instruction: reflectionInstruction,
                  extract: omTuning?.reflection?.extract,
                },
              },
      },
    });
    cachedMemoryKey = cacheKey;

    return cachedMemory;
  };

  return Object.assign(resolveMemory, {
    /**
     * Wait for background memory work (buffered observations, reflections, indexing) in every
     * instance this factory created. Await before closing storage.
     */
    async settled(): Promise<void> {
      // Drain every instance even if one rejects, so teardown can still close storage.
      await Promise.allSettled([cachedMemory?.settled(), ...[...retiredMemories].map(memory => memory.settled())]);
    },
  });
}
