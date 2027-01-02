import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { embedMany } from '@internal/ai-sdk-v4';
import type { TextPart } from '@internal/ai-sdk-v4';
import { embedMany as embedManyV5 } from '@internal/ai-sdk-v5';
import { embedMany as embedManyV6 } from '@internal/ai-v6';
import { embedMany as embedManyV7 } from '@internal/ai-v7';
import { MessageList } from '@mastra/core/agent';
import type { MastraDBMessage } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';

import { coreFeatures } from '@mastra/core/features';
import type { Mastra } from '@mastra/core/mastra';
import {
  MastraMemory,
  MESSAGE_EMBEDDING_CHARS_PER_TOKEN,
  buildMessageEmbeddingRows,
  chunkMessageText,
  getMemoryTokenBoundary,
  isAfterMemoryTokenBoundary,
  loadMessageHistory,
  normalizeMessageHistoryConfig,
  resolveMaxChunkChars,
  upsertMessageVectors,
  extractMessageEmbeddingText,
} from '@mastra/core/memory';
import type {
  MessageEmbeddingItem,
  MessageEmbeddingRows,
  MemoryConfigInternal,
  SharedMemoryConfig,
  StorageThreadType,
  WorkingMemoryTemplate,
  MessageDeleteInput,
  ObservationalMemoryOptions,
  MemoryConfig,
  MemoryRunState,
} from '@mastra/core/memory';
import { SpanType, EntityType } from '@mastra/core/observability';
import type { AnySpan, ObservabilityContext, MemoryOperationAttributes } from '@mastra/core/observability';
import { isProcessorWorkflow, TokenLimiterProcessor } from '@mastra/core/processors';
import type {
  ErrorProcessor,
  ErrorProcessorOrWorkflow,
  InputProcessor,
  InputProcessorOrWorkflow,
  OutputProcessor,
  OutputProcessorOrWorkflow,
} from '@mastra/core/processors';
import type { RequestContext } from '@mastra/core/request-context';
import type {
  StorageListThreadsInput,
  StorageListThreadsOutput,
  StorageListMessagesInput,
  StorageListMessagesByResourceIdInput,
  StorageListMessagesOutput,
  MemoryStorage,
  StorageCloneThreadInput,
  StorageCloneThreadOutput,
  StorageCopyThreadOutput,
  ThreadCloneMetadata,
  ObservationalMemoryRecord,
} from '@mastra/core/storage';
import type { ToolAction } from '@mastra/core/tools';
import { generateEmptyFromSchema } from '@mastra/core/utils';
import type { QueryResult, VectorFilter } from '@mastra/core/vector';
import { isStandardSchemaWithJSON, toStandardSchema } from '@mastra/schema-compat/schema';
import { Mutex } from 'async-mutex';
import type { JSONSchema7 } from 'json-schema';
import { LRUCache } from 'lru-cache';
import xxhash from 'xxhash-wasm';
import {
  assertNoReservedThreadBranchMetadata,
  createThreadBranchError,
  isOwnQueuedSignalRow,
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_METADATA_KEYS,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
} from './branching/core-compat';
import type {
  BranchThreadInput,
  BranchThreadOutput,
  GeneratedMessagePersistenceInput,
  GetThreadBranchInput,
  InternalThreadBranchMetadata,
  ListThreadBranchesInput,
  ListThreadBranchesOutput,
  ThreadBranchHistoryOutput,
} from './branching/core-compat';
import {
  compareMessageTuples,
  hasChildThread,
  listChildThreads,
  listChildThreadsPage,
  parseThreadBranchMetadata,
  resolveThreadLineage,
  validateThreadLineage,
  resourceHasBranch,
  sanitizeThread,
  serializeThreadBranchMetadata,
  threadBranchMetadataFields,
  toPublicThreadBranchMetadata,
} from './branching/lineage';
import {
  assertResourceHasNoReadyBranches,
  getThreadBranchParticipation,
  queryThreadMessages,
  resolveThreadBranchSegments,
} from './branching/query';
import type { ThreadBranchSegment } from './branching/query';
import { queryDistinctMessages, queryReachableVectorResults } from './branching/semantic-recall';
import type { ObservationalMemory, ObservationalMemoryConfig } from './processors/observational-memory';
import { withDurableObservationCursor } from './processors/observational-memory/message-utils';
import { remapObservationalMemoryRecord } from './processors/observational-memory/remap-record';
import { summarizeConversation, SUMMARIZE_THREAD_DEFAULTS } from './processors/observational-memory/summarize';
import type {
  SummarizeConversationOptions,
  SummarizeConversationResult,
} from './processors/observational-memory/summarize';
import { removeThreadObservationState } from './processors/observational-memory/thread-state';
import { TokenCounter } from './processors/observational-memory/token-counter';
import type { WidenedObservationalMemoryModel } from './processors/observational-memory/types';
import { WorkingMemoryExtractor } from './processors/observational-memory/working-memory-extractor';
import { WorkingMemoryInstructionCompat } from './processors/working-memory-instruction-compat';
import type { WorkingMemoryInstructionArgs } from './processors/working-memory-instruction-compat';
import { SUBCONSCIOUS_REMOVED_MESSAGE } from './removed-subconscious';
import { isSystemReminderMessage } from './system-reminders';
import { recallTool } from './tools/om-tools';
import { createWorkingMemoryTool, deepMergeWorkingMemory, parseWorkingMemoryJson } from './tools/working-memory';

export { asUserTurn, escapeTurnMarkup, sealTurnMarkup } from '@mastra/core/memory';
export type { TurnSpeaker } from '@mastra/core/memory';
export {
  ModelByInputTokens,
  type ModelByInputTokensConfig,
} from './processors/observational-memory/model-by-input-tokens';
export {
  Extractor,
  type ExtractorConfig,
  type ExtractorOnExtractedContext,
  type ExtractorRuntimeContext,
  type ExtractorSource,
} from './processors/observational-memory';
export { WorkingMemoryExtractor } from './processors/observational-memory/working-memory-extractor';
export {
  AUTO_MODEL_BY_PROVIDER,
  resolveAutoModelId,
  type ResolveAutoModelIdOptions,
} from './processors/observational-memory/auto-model';
export {
  KnowledgeSemanticIndexCoordinator,
  StaleKnowledgeSemanticIndexError,
  Subconscious,
} from './removed-subconscious';
export type {
  KnowledgeSemanticIndexCoordinatorConfig,
  ResolvedSubconsciousAgent,
  ResolvedSubconsciousConfig,
  SubconsciousBuiltInObservationAgent,
  SubconsciousBuiltInObservationConfig,
  SubconsciousConfig,
  SubconsciousCustomObservationConfig,
  SubconsciousObservationEntry,
} from './removed-subconscious';
export { summarizeConversation, SUMMARIZE_THREAD_DEFAULTS } from './processors/observational-memory/summarize';
export { recallTool } from './tools/om-tools';
export type { RecallMemory } from './tools/om-tools';
export type {
  SummarizeConversationOptions,
  SummarizeConversationResult,
  SummarizeModel,
} from './processors/observational-memory/summarize';

/**
 * Normalize a `boolean | object` observational memory config.
 * Returns the options object if enabled, undefined if disabled.
 * Inlined here to avoid importing runtime exports that don't exist on older @mastra/core versions.
 */
type MemoryObservationalMemoryOptions = Omit<ObservationalMemoryOptions, 'model' | 'observation' | 'reflection'> & {
  /** Append live relative-date cues after observations. Defaults to true. */
  liveDateHints?: ObservationalMemoryConfig['liveDateHints'];
  model?: ObservationalMemoryConfig['model'];
  observation?: ObservationalMemoryConfig['observation'];
  reflection?: ObservationalMemoryConfig['reflection'];
  activateAfterIdle?: ObservationalMemoryConfig['activateAfterIdle'];
  activateOnProviderChange?: ObservationalMemoryConfig['activateOnProviderChange'];
  temporalMarkers?: boolean;
  onDebugEvent?: ObservationalMemoryConfig['onDebugEvent'];
  hooks?: ObservationalMemoryConfig['hooks'];
  autoModels?: ObservationalMemoryConfig['autoModels'];
  canUseProvider?: ObservationalMemoryConfig['canUseProvider'];
  resolveModel?: ObservationalMemoryConfig['resolveModel'];
  /** @deprecated Subconscious was removed; attach `Knowledge` to the agent instead. Setting it throws. */
  experimental_subconscious?: unknown;
};

type MemoryOptions = Omit<MemoryConfigInternal, 'observationalMemory'> & {
  observationalMemory?: boolean | MemoryObservationalMemoryOptions;
};

type MemoryConstructorConfig = Omit<SharedMemoryConfig, 'options'> & {
  options?: MemoryOptions;
  /** @deprecated Memory no longer selects a Knowledge; attach `Knowledge` to the agent instead. Setting it throws. */
  knowledge?: unknown;
};

type RuntimeMemoryConfig = Omit<MemoryConfig, 'observationalMemory'> & {
  observationalMemory?: boolean | MemoryObservationalMemoryOptions;
};

type NormalizedObservationalMemoryConfig = MemoryObservationalMemoryOptions & {
  retrieval?: boolean | { vector?: boolean; scope?: 'thread' | 'resource'; instructions?: string };
};

type GeneratedMessages = {
  ids: readonly string[];
  timestampSource?: GeneratedMessagePersistenceInput['generatedTimestampSource'];
};

type MessageMutationOperation<T> = (
  validatedMessages: MastraDBMessage[],
  existingMessagesById: Map<string, MastraDBMessage>,
) => Promise<T>;

/**
 * How a mutation's attempt outside the branch tree ended: it ran; a thread turned out to be in a branch tree
 * (nothing was written, and the stored rows it read come back); or the batch does not fit that path.
 */
type OutsideBranchTreeAttempt<T> =
  | { kind: 'applied'; result: T }
  | { kind: 'found-branch-tree'; existingMessages: MastraDBMessage[] }
  | { kind: 'not-eligible' };

const NOT_ELIGIBLE = { kind: 'not-eligible' } as const;

/** A thread a batch writes to, with the resource its messages claim for it. */
type ClaimedOwner = { id: string; resourceId: string };

/** What chooses a mutation's locks: the stored rows, the threads it touches, and whether any is in a branch tree. */
type LockScope = { existingMessages: MastraDBMessage[]; ownerThreadIds: string[]; touchesBranchTree: boolean };

/*
 * Compatibility note: the working-memory and system-reminder helpers below are
 * intentionally copied from @mastra/core instead of imported from
 * @mastra/core/memory. @mastra/memory's peer range permits older core versions
 * that do not export these newer helper names, and importing them can crash a
 * published memory build during ESM instantiation before user code runs.
 *
 * Until v2 can tighten the peer contract, keep these copies manually in sync
 * with packages/core/src/memory/working-memory-utils.ts,
 * packages/core/src/memory/system-reminders.ts, and
 * packages/core/src/agent/signals.ts. Those source files also carry
 * compatibility notes that point back here. isSystemReminderMessage lives in
 * ./system-reminders so observational memory can share it.
 */
const WORKING_MEMORY_START_TAG = '<working_memory>';
const WORKING_MEMORY_END_TAG = '</working_memory>';

/** The smallest store page that holds store rows [start, start + size) in one read. */
function coveringStorePage(start: number, size: number): { page: number; perPage: number } {
  for (let perPage = size; ; perPage++) {
    const page = Math.floor(start / perPage);
    if (start + size <= (page + 1) * perPage) return { page, perPage };
  }
}

/** Thread-list order as the stores apply it: the sort field, then id, both in one direction. */
function threadListComparator(
  orderBy: StorageListThreadsInput['orderBy'],
): (a: StorageThreadType, b: StorageThreadType) => number {
  const field = orderBy?.field === 'updatedAt' ? 'updatedAt' : 'createdAt';
  const sign = orderBy?.direction === 'ASC' ? 1 : -1;
  return (a, b) => {
    const byField = new Date(a[field]).getTime() - new Date(b[field]).getTime();
    if (byField !== 0) return sign * byField;
    return sign * (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null;
}

// Approval resumes can save a snapshot taken before a background task finished.
// Keep that task's outcome without losing new text or other calls from the resume.
function keepFinishedBackgroundResults(message: MastraDBMessage, stored?: MastraDBMessage): MastraDBMessage {
  if (
    !stored ||
    stored.threadId !== message.threadId ||
    stored.resourceId !== message.resourceId ||
    stored.role !== 'assistant' ||
    message.role !== 'assistant'
  )
    return message;

  let content = message.content;
  for (const done of stored.content.parts) {
    if (done.type !== 'tool-invocation') continue;
    const task = done.providerMetadata?.mastra?.backgroundTask;
    if (!isRecord(task) || typeof task.taskId !== 'string' || (task.status !== 'completed' && task.status !== 'failed'))
      continue;
    const { toolCallId, toolName } = done.toolInvocation;
    const index = content.parts.findIndex(part => {
      if (
        part.type !== 'tool-invocation' ||
        part.toolInvocation.toolCallId !== toolCallId ||
        part.toolInvocation.toolName !== toolName
      )
        return false;
      const incoming = part.providerMetadata?.mastra?.backgroundTask;
      if (isRecord(incoming)) return incoming.status === 'running' && incoming.taskId === task.taskId;
      return part.toolInvocation.state === 'call' || part.toolInvocation.state === 'partial-call';
    });
    if (index === -1) continue;
    if (content === message.content) content = { ...content, parts: [...content.parts] };
    content.parts[index] = done;
    const tasks = stored.content.metadata?.backgroundTasks;
    if (isRecord(tasks) && Object.hasOwn(tasks, toolCallId)) {
      const current = content.metadata?.backgroundTasks;
      content.metadata = {
        ...content.metadata,
        backgroundTasks: { ...(isRecord(current) && current), [toolCallId]: tasks[toolCallId] },
      };
    }
    for (const key of ['suspendedTools', 'pendingToolApprovals']) {
      const open = content.metadata?.[key];
      const storedOpen = stored.content.metadata?.[key];
      if (!isRecord(open) || !Object.hasOwn(open, toolCallId)) continue;
      if (isRecord(storedOpen) && Object.hasOwn(storedOpen, toolCallId)) continue;
      const remaining = { ...open };
      delete remaining[toolCallId];
      content.metadata = { ...content.metadata, [key]: remaining };
      if (!Object.keys(remaining).length) delete content.metadata[key];
    }
    if (content.toolInvocations) {
      const result = done.toolInvocation;
      // The legacy projection has no output-error state.
      content.toolInvocations =
        result.state === 'result'
          ? content.toolInvocations.map(call =>
              call.toolCallId === toolCallId
                ? { ...call, state: 'result' as const, args: result.args, result: result.result }
                : call,
            )
          : content.toolInvocations.filter(call => call.toolCallId !== toolCallId);
    }
  }
  return content === message.content ? message : { ...message, content };
}

export function extractWorkingMemoryTags(text: string): string[] | null {
  const results: string[] = [];
  let pos = 0;

  while (pos < text.length) {
    const start = text.indexOf(WORKING_MEMORY_START_TAG, pos);
    if (start === -1) break;

    const end = text.indexOf(WORKING_MEMORY_END_TAG, start + WORKING_MEMORY_START_TAG.length);
    if (end === -1) break;

    results.push(text.substring(start, end + WORKING_MEMORY_END_TAG.length));
    pos = end + WORKING_MEMORY_END_TAG.length;
  }

  return results.length > 0 ? results : null;
}

export function removeWorkingMemoryTags(text: string): string {
  let result = '';
  let pos = 0;

  while (pos < text.length) {
    const start = text.indexOf(WORKING_MEMORY_START_TAG, pos);
    if (start === -1) {
      result += text.substring(pos);
      break;
    }

    result += text.substring(pos, start);

    const end = text.indexOf(WORKING_MEMORY_END_TAG, start + WORKING_MEMORY_START_TAG.length);
    if (end === -1) {
      result += text.substring(start);
      break;
    }

    pos = end + WORKING_MEMORY_END_TAG.length;
  }

  return result;
}

export function extractWorkingMemoryContent(text: string): string | null {
  const start = text.indexOf(WORKING_MEMORY_START_TAG);
  if (start === -1) return null;

  const contentStart = start + WORKING_MEMORY_START_TAG.length;
  const end = text.indexOf(WORKING_MEMORY_END_TAG, contentStart);
  if (end === -1) return null;

  return text.substring(contentStart, end);
}

type MastraMessagePart = MastraDBMessage['content']['parts'][number];
const UPDATE_WORKING_MEMORY_TOOL_NAME = 'updateWorkingMemory';

// Google's documented dummy signature for Gemini function calls without a real one.
const SKIP_THOUGHT_SIGNATURE_VALIDATOR = 'skip_thought_signature_validator';

/**
 * Removes `updateWorkingMemory` tool invocations from stored message parts, one step
 * at a time. A step starts at a `step-start` part, or where a tool part is followed by
 * a non-tool part (the same boundary prompt conversion uses when markers are missing).
 * A step whose tool calls were all working-memory calls loses its tool-call/tool-result
 * boundary once they are removed. If only reasoning is left, the whole step is dropped:
 * replaying that signed reasoning merges it into the next step's assistant message,
 * which providers such as Anthropic reject (see #22798).
 */
function removeWorkingMemoryToolInvocationParts(parts: MastraMessagePart[]): MastraMessagePart[] {
  const isWorkingMemoryCall = (part: MastraMessagePart) =>
    part?.type === 'tool-invocation' && part.toolInvocation?.toolName === UPDATE_WORKING_MEMORY_TOOL_NAME;

  if (!parts.some(isWorkingMemoryCall)) return parts;

  const steps: MastraMessagePart[][] = [];
  parts.forEach((part, i) => {
    const previous = parts[i - 1];
    const startsStep =
      part?.type === 'step-start' || (previous?.type === 'tool-invocation' && part?.type !== 'tool-invocation');
    if (startsStep || steps.length === 0) steps.push([]);
    steps[steps.length - 1]!.push(part);
  });

  return steps.flatMap(step => {
    if (!step.some(isWorkingMemoryCall)) return step;
    const remaining = step.filter(part => !isWorkingMemoryCall(part));
    // Gemini signs only the first call of a parallel step and rejects a replayed step
    // whose first call is unsigned. When the signed call was the working-memory call,
    // mark the first surviving call with Google's documented skip-validator signature
    // (#27231). The real signature is bound to the removed call, so it is not moved.
    // A signature already on the surviving call wins.
    const targetIndex = remaining.findIndex(part => part?.type === 'tool-invocation');
    const target = remaining[targetIndex];
    if (target?.type === 'tool-invocation') {
      let providerMetadata = target.providerMetadata;
      for (const removed of step) {
        if (!isWorkingMemoryCall(removed)) continue;
        for (const [provider, metadata] of Object.entries(removed.providerMetadata ?? {})) {
          if (metadata?.thoughtSignature === undefined) continue;
          if (providerMetadata?.[provider]?.thoughtSignature !== undefined) continue;
          providerMetadata = {
            ...providerMetadata,
            [provider]: { ...providerMetadata?.[provider], thoughtSignature: SKIP_THOUGHT_SIGNATURE_VALIDATOR },
          };
        }
      }
      if (providerMetadata !== target.providerMetadata) remaining[targetIndex] = { ...target, providerMetadata };
    }
    const onlyReasoningLeft = remaining.every(
      part =>
        part?.type === 'step-start' ||
        part?.type === 'reasoning' ||
        (part?.type === 'text' && !removeWorkingMemoryTags(part.text ?? '').trim()),
    );
    return onlyReasoningLeft ? [] : remaining;
  });
}

/**
 * Removes `updateWorkingMemory` entries from the legacy `toolInvocations` array so
 * prompt conversion cannot re-add a stripped working-memory call.
 */
function removeWorkingMemoryToolInvocations(
  toolInvocations: MastraDBMessage['content']['toolInvocations'],
): MastraDBMessage['content']['toolInvocations'] {
  if (!toolInvocations?.some(invocation => invocation.toolName === UPDATE_WORKING_MEMORY_TOOL_NAME)) {
    return toolInvocations;
  }
  const remaining = toolInvocations.filter(invocation => invocation.toolName !== UPDATE_WORKING_MEMORY_TOOL_NAME);
  return remaining.length > 0 ? remaining : undefined;
}

// Keep this union and the recall helpers in sync with core without requiring newer peer exports.
type RecallSignalType = 'user' | 'state' | 'reactive' | 'notification' | 'user-message' | 'system-reminder';

function isRecallSignalType(type: unknown): type is RecallSignalType {
  return (
    type === 'user' ||
    type === 'state' ||
    type === 'reactive' ||
    type === 'notification' ||
    type === 'user-message' ||
    type === 'system-reminder'
  );
}

function getRecallSignalType(message: MastraDBMessage): RecallSignalType | undefined {
  if (!isRecord(message.content)) return undefined;

  for (const part of message.content.parts) {
    if (
      (part.type === 'data-signal' || part.type === 'data-user-message') &&
      isRecord(part.data) &&
      isRecallSignalType(part.data.type)
    ) {
      return part.data.type;
    }
  }

  const metadata = message.content.metadata;
  if (message.role === 'signal' && isRecord(metadata) && isRecord(metadata.signal)) {
    if (isRecallSignalType(metadata.signal.type)) return metadata.signal.type;
  }

  return isSystemReminderMessage(message) ? 'system-reminder' : undefined;
}

function filterSystemReminderMessages(
  messages: MastraDBMessage[],
  includeSystemReminders?: boolean,
  hideSignals?: boolean | RecallSignalType[],
): MastraDBMessage[] {
  if (hideSignals === false) return messages;
  if (hideSignals !== undefined) {
    return messages.filter(message => {
      const type = getRecallSignalType(message);
      return type === undefined || (hideSignals !== true && !hideSignals.includes(type));
    });
  }

  // TODO: In the next breaking release, align the history default with streams (exclude none).
  if (includeSystemReminders) {
    return messages;
  }

  return messages.filter(message => !isSystemReminderMessage(message));
}

// Local copy for compatibility with core versions that predate this export. Keep in sync with
// packages/core/src/agent/signals.ts until the peer range can be tightened.
function isTransientSignalMessage(message: MastraDBMessage): boolean {
  if (message.role !== 'signal' || !isRecord(message.content)) {
    return false;
  }
  const metadata = message.content.metadata;
  return (
    isRecord(metadata) &&
    isRecord(metadata.signal) &&
    !Array.isArray(metadata.signal) &&
    metadata.signal.transient === true
  );
}

const DEFAULT_WORKING_MEMORY_TEMPLATE = `
# User Information
- **First Name**: 
- **Last Name**: 
- **Location**: 
- **Occupation**: 
- **Interests**: 
- **Goals**: 
- **Events**: 
- **Facts**: 
- **Projects**: 
`;

/**
 * True when the installed `@mastra/core` builds its WorkingMemory processor with the memory instance as the
 * instruction provider. Cores from before `MastraMemory.getWorkingMemoryInstruction` existed (up to and
 * including 1.86.0-alpha.5) don't, and render their own built-in text. Checked per call, not at import.
 */
function coreRendersWorkingMemoryInstructionThroughMemory(): boolean {
  return 'getWorkingMemoryInstruction' in MastraMemory.prototype;
}

function normalizeObservationalMemoryConfig(
  config: boolean | MemoryObservationalMemoryOptions | undefined,
): NormalizedObservationalMemoryConfig | undefined {
  if (config === true) return { model: 'auto' };
  if (config === false || config === undefined) return undefined;
  if (typeof config === 'object' && config.enabled === false) return undefined;
  return config as NormalizedObservationalMemoryConfig;
}

/**
 * Observer model selection (`observation.model`, else top-level `model`), read into the widened
 * model type first: combining values of the public type makes TS subtype-reduce the model-id
 * literal union, which fails with TS2590 once the provider registry is large enough.
 */
function selectObserverModel(
  omConfig: NormalizedObservationalMemoryConfig,
): WidenedObservationalMemoryModel | undefined {
  const observationModel: WidenedObservationalMemoryModel | undefined = omConfig.observation?.model;
  const topLevelModel: WidenedObservationalMemoryModel | undefined = omConfig.model;
  return observationModel ?? topLevelModel;
}

function hasWorkingMemoryExtractor(
  extractors: NonNullable<NonNullable<ObservationalMemoryConfig['observation']>['extract']> | undefined,
): boolean {
  return !!extractors?.some(extractor => extractor.slug === 'working-memory');
}

// Re-export for testing purposes
export { deepMergeWorkingMemory };

const DEFAULT_MESSAGE_RANGE = { before: 1, after: 1 } as const;
const DEFAULT_TOP_K = 4;
const VECTOR_DELETE_BATCH_SIZE = 100;

// Upper bound on how long `deleteThread` waits for in-flight observational-memory
// cycles on that thread. Well under the engine's 30s default, which is sized for
// server endpoints rather than a user-facing delete. Exceeding it degrades to
// deleting anyway; the liveness checks in the observation strategies' `persist`
// still keep a late cycle from writing to a thread that no longer exists.
const OM_DELETE_DRAIN_TIMEOUT_MS = 10_000;

// Max number of distinct contents whose embeddings are kept in the in-process
// cache. Bounds memory so a long-running Memory instance can't accumulate every
// message/query it has ever embedded (each entry holds chunk text + vectors).
// Matches the default used by the core SemanticRecall embedding cache.
const DEFAULT_EMBEDDING_CACHE_MAX_SIZE = 1000;

/**
 * Gives Mastra agents conversation history, with optional working memory,
 * semantic recall, and observational memory.
 *
 * @remarks
 * Configure storage on this instance or its Mastra instance before use.
 * See the bundled docs for setup and conversation identifiers.
 *
 * @example
 * Attach memory to an agent; `yourModel` is your configured model.
 * ```typescript
 * import { Agent } from '@mastra/core/agent';
 * import { Memory } from '@mastra/memory';
 *
 * const agent = new Agent({
 *   id: 'assistant',
 *   name: 'Assistant',
 *   instructions: 'You are a helpful assistant.',
 *   model: yourModel,
 *   memory: new Memory(),
 * });
 * ```
 *
 * @see For documentation bundled with your installed package, locate
 * `@mastra/memory/package.json` with your project's resolver or package-manager
 * tooling, then read `dist/docs/SKILL.md` from that package root and follow its
 * reference links. Use package-manager tools for virtual or archived packages.
 *
 * @see [Memory documentation](https://mastra.ai/docs/memory/overview)
 * if packaged docs are unavailable.
 */
const invalidMerge = (text: string) =>
  new MastraError({
    id: 'MEMORY_WORKING_MEMORY_MERGE_INVALID',
    domain: ErrorDomain.MASTRA_MEMORY,
    category: ErrorCategory.USER,
    text,
  });

/** Same id and text as the error core storage adapters throw from their observational-memory methods. */
const observationalMemoryNotSupportedError = (adapter: string) =>
  new MastraError({
    id: 'MASTRA_STORAGE_OBSERVATIONAL_MEMORY_NOT_SUPPORTED',
    domain: ErrorDomain.STORAGE,
    category: ErrorCategory.USER,
    text:
      `Observational memory is enabled, but the storage adapter ${adapter} does not support it. ` +
      'Use a storage adapter that supports observational memory, or disable observational memory.',
    details: { adapter },
  });

type ProcessorGraphEntry = { type: string; step?: unknown; steps?: ProcessorGraphEntry[] };

/**
 * Whether a processor with `id` is configured, either at the top level or as a step
 * anywhere inside a processor workflow (sequential, branch, parallel, loop, foreach, nested workflow).
 * Workflow steps built with `createStep(processor)` carry `processorId`, which survives step id
 * rewrites (the Editor renames graph steps to `processor:<graph step id>`); older core versions
 * only carry the id `processor:<id>`.
 * A step inside a branch counts even though it only runs when that branch is taken.
 */
function hasConfiguredProcessorId(processors: readonly unknown[], id: string): boolean {
  const seen = new Set<unknown>();

  const matchesStep = (step: unknown): boolean => {
    if (!step || typeof step !== 'object' || seen.has(step)) return false;
    seen.add(step);
    const {
      processorId,
      id: stepId,
      stepGraph,
    } = step as {
      processorId?: unknown;
      id?: unknown;
      stepGraph?: ProcessorGraphEntry[];
    };
    // A workflow counts only through its steps; its own id names the workflow, not a processor.
    if (Array.isArray(stepGraph)) return stepGraph.some(matchesEntry);
    // `processorId` is authoritative; older core versions only carry the step id `processor:<id>`.
    return processorId !== undefined ? processorId === id : stepId === `processor:${id}`;
  };

  // `loop` and `foreach` wrap a nested graph entry in `step` rather than a step.
  const isEntry = (value: unknown): value is ProcessorGraphEntry =>
    !!value && typeof value === 'object' && 'type' in value && 'step' in value;

  const matchesEntry = (entry: ProcessorGraphEntry): boolean =>
    (isEntry(entry.step) ? matchesEntry(entry.step) : matchesStep(entry.step)) ||
    (entry.steps ?? []).some(matchesEntry);

  return processors.some(processor =>
    // A workflow's own id names the workflow, not a processor; only its steps count.
    isProcessorWorkflow(processor) ? matchesStep(processor) : (processor as { id?: unknown }).id === id,
  );
}

type MemorySpan = Pick<AnySpan, 'end' | 'error'> | undefined;

/** Ends a memory operation's span. Tracing must never fail the operation. */
function endMemorySpan(span: MemorySpan, options: Parameters<AnySpan['end']>[0]): void {
  try {
    span?.end(options);
  } catch {
    // Tracing must never fail the operation.
  }
}

/** Ends a memory operation's span with its error, which the caller then rethrows unchanged. */
function failMemorySpan(span: MemorySpan, error: unknown, metadata?: Record<string, unknown>): void {
  try {
    span?.error({ error: error as Error, endSpan: true, ...(metadata ? { metadata } : {}) });
  } catch {
    // Tracing must never replace the operation's error.
  }
}

export class Memory extends MastraMemory {
  protected override createMemoryTokenCounter() {
    return new TokenCounter();
  }

  override get supportsThreadBranching(): boolean {
    return true;
  }

  private _omEngine: Promise<ObservationalMemory | null> | undefined;
  private _omEngineInstance: ObservationalMemory | null | undefined;
  private _mastraInstance: Mastra | undefined;

  /**
   * Every vector cleanup that deleteThread or deleteMessages started in the background.
   * Callers do not wait for the cleanup, so this handle is the only join point.
   */
  private pendingVectorCleanup: Promise<void> = Promise.resolve();

  /**
   * Adds a background vector cleanup to the join handle.
   * The handle keeps the earlier cleanups, so it settles only after all of them end.
   */
  private trackVectorCleanup(cleanup: Promise<void>): void {
    this.pendingVectorCleanup = Promise.allSettled([this.pendingVectorCleanup, cleanup]).then(() => undefined);
  }

  /**
   * Resolve once all background work this Memory started has finished: observational-memory
   * cycles (buffered observation and reflection, including the nested agent runs they spawn)
   * and vector cleanup from `deleteThread` / `deleteMessages`.
   *
   * Callers that own the storage connection should await this before closing it, otherwise
   * background statements can race the close.
   *
   * ```ts
   * await agent.generate('hello', { memory: { thread, resource } });
   * await memory.settled();
   * await store.close();
   * ```
   */
  override async settled(scope?: { threadId?: string | null; resourceId?: string | null }): Promise<void> {
    await this.pendingVectorCleanup;
    // Only join an engine that already exists — never instantiate one just to drain it.
    const engine = this._omEngine ? await this._omEngine : this._omEngineInstance;
    await engine?.settled(scope);
    // Observational-memory cycles can start further vector cleanup; drain once more.
    await this.pendingVectorCleanup;
  }

  /**
   * The shared ObservationalMemory engine. Lazily created on first access.
   * Resolves to `null` when the memory store does not support observational memory, so
   * callers outside an agent run (routes, recall, cloning) return empty results.
   */
  get omEngine(): Promise<ObservationalMemory | null> {
    return this.getOMEngineForProcessor().then(engine =>
      engine?.getStorage().supportsObservationalMemory ? engine : null,
    );
  }

  /**
   * The engine the observational-memory processor runs on. Not gated on store support:
   * `createOMProcessor()` throws for an unsupported store instead of history being dropped silently.
   */
  private getOMEngineForProcessor(): Promise<ObservationalMemory | null> {
    if (!this._omEngine) {
      this._omEngine = this._initOMEngine().then(engine => {
        this._omEngineInstance = engine;
        if (engine && this._mastraInstance) {
          engine.__registerMastra(this._mastraInstance);
        }
        return engine;
      });
    }
    return this._omEngine;
  }

  __registerMastra(mastra: Mastra): void {
    super.__registerMastra(mastra);
    this._mastraInstance = mastra;
    if (this._omEngineInstance) {
      this._omEngineInstance.__registerMastra(mastra);
    } else {
      void this._omEngine?.then(engine => engine?.__registerMastra(mastra));
    }
  }

  // Undefined while the base constructor runs getMergedThreadConfig to build threadConfig;
  // true once this class's field initializers have run.
  private readonly derivedFieldsInitialized = true;
  private warnedIgnoredCallObservationalMemory = false;

  public override getMergedThreadConfig(config?: MemoryConfigInternal): MemoryConfigInternal {
    const merged = super.getMergedThreadConfig(config);
    // The OM engine is built from the instance config only (_initOMEngine), so a per-call
    // opt-in on an instance without OM has nothing to observe or save the turn. Treat it as off
    // so message history keeps saving instead of every engine skipping persistence.
    if (
      this.derivedFieldsInitialized &&
      !normalizeObservationalMemoryConfig(this.threadConfig.observationalMemory) &&
      normalizeObservationalMemoryConfig(merged.observationalMemory)
    ) {
      if (!this.warnedIgnoredCallObservationalMemory) {
        this.warnedIgnoredCallObservationalMemory = true;
        this.logger.warn(
          'observationalMemory is enabled in call options but not on the Memory instance; it is ignored and message history is used instead. Configure observationalMemory on new Memory({ options }).',
        );
      }
      return this.applyManagedWorkingMemoryDefaults({ ...merged, observationalMemory: false });
    }
    return this.applyManagedWorkingMemoryDefaults(merged);
  }

  private applyManagedWorkingMemoryDefaults(config: MemoryConfigInternal): MemoryConfigInternal {
    const omConfig = normalizeObservationalMemoryConfig(
      config.observationalMemory as boolean | MemoryObservationalMemoryOptions | undefined,
    );
    if (!omConfig?.observation?.manageWorkingMemory || !config.workingMemory?.enabled) {
      return config;
    }

    const currentWorkingMemory = config.workingMemory;
    const workingMemory = {
      ...currentWorkingMemory,
      agentManaged: currentWorkingMemory.agentManaged ?? false,
      useStateSignals: currentWorkingMemory.useStateSignals ?? true,
    };
    const observation = (omConfig.observation ?? {}) as NonNullable<ObservationalMemoryConfig['observation']>;
    const extract = observation.extract ?? [];

    return {
      ...config,
      workingMemory,
      observationalMemory: {
        ...omConfig,
        observation: {
          ...observation,
          extract: hasWorkingMemoryExtractor(extract) ? extract : [...extract, new WorkingMemoryExtractor()],
        },
      },
    } as MemoryConfigInternal;
  }

  constructor(config: MemoryConstructorConfig = {}) {
    const om = config.options?.observationalMemory;
    if (
      (config.knowledge !== undefined && config.knowledge !== false) ||
      (typeof om === 'object' && om?.experimental_subconscious !== undefined)
    ) {
      throw new Error(SUBCONSCIOUS_REMOVED_MESSAGE);
    }
    const { knowledge: _knowledge, ...sharedConfig } = config;
    super({ name: 'Memory', ...sharedConfig } as { name: string } & SharedMemoryConfig);

    const mergedConfig = this.getMergedThreadConfig({
      workingMemory: config.options?.workingMemory || {
        // these defaults are now set inside @mastra/core/memory in getMergedThreadConfig.
        // In a future release we can remove it from this block - for now if we remove it
        // and someone bumps @mastra/memory without bumping @mastra/core the defaults wouldn't exist yet
        enabled: false,
        template: this.defaultWorkingMemoryTemplate,
      },
      observationalMemory: config.options?.observationalMemory as ObservationalMemoryOptions | boolean | undefined,
    });
    this.assertWorkingMemoryStateSignalsCompatibility(mergedConfig);
    this.threadConfig = mergedConfig;

    // Fail at construction rather than on the first save.
    resolveMaxChunkChars({ maxChunkChars: this.configuredMaxChunkChars });

    // Validate retrieval vector config at construction time
    const omConfig = normalizeObservationalMemoryConfig(mergedConfig.observationalMemory);
    if (omConfig?.retrieval && typeof omConfig.retrieval === 'object' && omConfig.retrieval.vector) {
      if (!this.vector) {
        throw new Error(
          '`retrieval: { vector: true }` requires a vector store. Pass a `vector` option to your Memory instance.',
        );
      }
      if (!this.embedder && !this.isSelfEmbedding) {
        throw new Error(
          '`retrieval: { vector: true }` requires an embedder, or a vector store that generates embeddings itself. Pass an `embedder` option to your Memory instance.',
        );
      }
    }
  }

  /**
   * Gets the memory storage domain, throwing if not available.
   */
  protected async getMemoryStore(): Promise<MemoryStorage> {
    const store = await this.storage.getStore('memory');
    if (!store) {
      throw new Error(`Memory storage domain is not available on ${this.storage.constructor.name}`);
    }
    return store;
  }

  async listMessagesByResourceId(args: StorageListMessagesByResourceIdInput): Promise<StorageListMessagesOutput> {
    const memoryStore = await this.getMemoryStore();
    await assertResourceHasNoReadyBranches(memoryStore, args.resourceId);
    return memoryStore.listMessagesByResourceId(args);
  }

  protected async validateThreadIsOwnedByResource(threadId: string, resourceId: string, config: MemoryConfigInternal) {
    const resourceScope =
      (typeof config?.semanticRecall === 'object' && config?.semanticRecall?.scope !== `thread`) ||
      config.semanticRecall === true;

    const thread = await this.getThreadById({ threadId });

    // For resource-scoped semantic recall, we don't need to validate that the specific thread exists
    // because we're searching across all threads for the resource
    if (!thread && !resourceScope) {
      throw new Error(`No thread found with id ${threadId}`);
    }

    // If thread exists, validate it belongs to the correct resource
    if (thread && thread.resourceId !== resourceId) {
      throw new Error(
        `Thread with id ${threadId} is for resource with id ${thread.resourceId} but resource ${resourceId} was queried.`,
      );
    }

    return thread;
  }

  private createMemorySpan(
    operationType: MemoryOperationAttributes['operationType'],
    observabilityContext?: Partial<ObservabilityContext>,
    input?: any,
    attributes?: Partial<MemoryOperationAttributes>,
  ) {
    const currentSpan = observabilityContext?.tracingContext?.currentSpan;
    if (!currentSpan) return undefined;
    try {
      return currentSpan.createChildSpan({
        type: SpanType.MEMORY_OPERATION,
        name: `memory: ${operationType}`,
        entityType: EntityType.MEMORY,
        entityName: 'Memory',
        input,
        attributes: { operationType, ...attributes },
      });
    } catch {
      // Tracing must never fail the memory operation.
      return undefined;
    }
  }

  async recall(
    args: StorageListMessagesInput & {
      threadConfig?: MemoryConfigInternal;
      vectorSearchString?: string;
      /** @deprecated Use hideSignals: [] to include all, or ['reactive', 'system-reminder'] to hide reminders. */
      includeSystemReminders?: boolean;
      /** true hides all recognized signals, false includes all, or select exact stored types with an array. Overrides includeSystemReminders. */
      hideSignals?: boolean | RecallSignalType[];
      threadId: string;
      observabilityContext?: Partial<ObservabilityContext>;
    },
  ): Promise<{
    messages: MastraDBMessage[];
    usage?: { tokens: number };
    total: number;
    page: number;
    perPage: number | false;
    hasMore: boolean;
  }> {
    const {
      threadId,
      resourceId,
      perPage: perPageArg,
      page,
      orderBy,
      threadConfig,
      vectorSearchString,
      includeSystemReminders,
      hideSignals,
      filter,
      includeTotal,
      include: callerInclude,
    } = args;
    const config = this.getMergedThreadConfig(threadConfig || {});
    const semanticRecallEnabled = Boolean(config.semanticRecall);
    const history = normalizeMessageHistoryConfig(config.lastMessages, config.messageHistory);
    const historyDisabledByConfig = !history.enabled && perPageArg === undefined;
    const shouldUseTokenLoader = perPageArg === undefined && history.enabled && history.maxTokens !== undefined;

    const span = this.createMemorySpan(
      'recall',
      args.observabilityContext,
      { threadId, resourceId, vectorSearchString },
      {
        semanticRecallEnabled,
        lastMessages: config.lastMessages,
      },
    );

    try {
      // A disabled history configuration must not touch storage or validate thread ownership.
      if (historyDisabledByConfig && (!config.semanticRecall || !vectorSearchString || !this.vector)) {
        const result = {
          messages: [],
          usage: undefined,
          total: 0,
          page: page ?? 0,
          perPage: 0,
          hasMore: false,
        };
        span?.end({ output: { success: true }, attributes: { messageCount: 0 } });
        return result;
      }

      const validatedThread = resourceId
        ? await this.validateThreadIsOwnedByResource(threadId, resourceId, config)
        : undefined;

      // Use perPage from args if provided, otherwise use the normalized count limit.
      // Token-only history is loaded through finite pages below and never maps to `false`.
      const perPage = perPageArg !== undefined ? perPageArg : (history.maxMessages ?? 0);

      // When limiting messages (perPage !== false) without explicit orderBy, we need to:
      // 1. Query DESC to get the NEWEST messages (not oldest)
      // 2. Reverse results to restore chronological order for the LLM
      // Without this fix, "lastMessages: 64" returns the OLDEST 64 messages, not the last 64.
      const shouldGetNewestAndReverse = !orderBy && perPage !== false;
      const effectiveOrderBy = shouldGetNewestAndReverse
        ? { field: 'createdAt' as const, direction: 'DESC' as const }
        : orderBy;

      const vectorResults: {
        id: string;
        score: number;
        metadata?: Record<string, any>;
        vector?: number[];
      }[] = [];

      // Log memory recall parameters, excluding potentially large schema objects
      this.logger.debug('Memory recall', {
        threadId,
        perPage,
        page,
        orderBy: effectiveOrderBy,
        hasWorkingMemorySchema: Boolean(config.workingMemory?.schema),
        workingMemoryEnabled: config.workingMemory?.enabled,
        semanticRecallEnabled,
        historyDisabledByConfig,
      });

      const defaultRange = DEFAULT_MESSAGE_RANGE;
      const defaultTopK = DEFAULT_TOP_K;

      const vectorConfig =
        typeof config?.semanticRecall === `boolean`
          ? {
              topK: defaultTopK,
              messageRange: defaultRange,
            }
          : {
              topK: config?.semanticRecall?.topK ?? defaultTopK,
              messageRange: config?.semanticRecall?.messageRange ?? defaultRange,
            };

      const resourceScope =
        (typeof config?.semanticRecall === 'object' && config?.semanticRecall?.scope !== `thread`) ||
        config.semanticRecall === true;

      // Guard: If resource-scoped semantic recall is enabled but no resourceId is provided, throw an error
      if (resourceScope && !resourceId && config?.semanticRecall && vectorSearchString) {
        throw new Error(
          `Memory error: Resource-scoped semantic recall is enabled but no resourceId was provided. ` +
            `Either provide a resourceId or explicitly set semanticRecall.scope to 'thread'.`,
        );
      }

      const memoryStore = await this.getMemoryStore();
      const semanticBranchSegments =
        config.semanticRecall && vectorSearchString
          ? await this.resolveSemanticBranchSegments(memoryStore, threadId, resourceScope ? resourceId : undefined)
          : undefined;

      let usage: { tokens: number } | undefined;

      if (config?.semanticRecall && vectorSearchString && this.vector) {
        const scopeFilter = resourceScope ? { resource_id: resourceId } : { thread_id: threadId };
        const userFilter = typeof config.semanticRecall === 'object' ? config.semanticRecall.filter : undefined;
        const combinedFilter = userFilter ? { $and: [scopeFilter, userFilter] } : scopeFilter;
        const recallThreshold = typeof config.semanticRecall === 'object' ? config.semanticRecall.threshold : undefined;
        // Checked before counting toward topK, so a store that ignores filters cannot let an
        // out-of-scope or below-threshold hit take an eligible message's slot.
        const isEligibleHit = (r: QueryResult) =>
          (recallThreshold === undefined || r.score >= recallThreshold) &&
          (resourceScope ? r.metadata?.resource_id === resourceId : r.metadata?.thread_id === threadId);

        if (this.isSelfEmbedding) {
          const { indexName } = await this.createEmbeddingIndex(undefined, config);
          // `queryText` is accepted only by self-embedding stores, which is the only kind
          // reached here, so it is not on the shared QueryVectorParams.
          vectorResults.push(
            ...(await queryDistinctMessages(
              vectorConfig.topK,
              topK =>
                this.vector!.query({ indexName, queryText: vectorSearchString, topK, filter: combinedFilter } as never),
              isEligibleHit,
            )),
          );
        } else {
          const result = await this.embedMessageContent(vectorSearchString!);
          usage = result.usage;
          const { embeddings, dimension } = result;
          const { indexName } = await this.createEmbeddingIndex(dimension, config);

          await Promise.all(
            embeddings.map(async embedding => {
              if (typeof this.vector === `undefined`) {
                throw new Error(
                  `Tried to query vector index ${indexName} but this Memory instance doesn't have an attached vector db.`,
                );
              }

              if (semanticBranchSegments) {
                vectorResults.push(
                  ...(await queryReachableVectorResults({
                    memoryStore,
                    segments: semanticBranchSegments,
                    topK: vectorConfig.topK,
                    threshold: typeof config.semanticRecall === 'object' ? config.semanticRecall.threshold : undefined,
                    userFilter,
                    query: (topK, branchFilter) =>
                      this.vector!.query({
                        // The SemanticRecall processor writes rows to a configured custom index.
                        indexName:
                          (typeof config.semanticRecall === 'object' ? config.semanticRecall.indexName : undefined) ??
                          indexName,
                        queryVector: embedding,
                        topK,
                        filter: branchFilter,
                      }),
                  })),
                );
              } else {
                vectorResults.push(
                  ...(await queryDistinctMessages(
                    vectorConfig.topK,
                    topK => this.vector!.query({ indexName, queryVector: embedding, topK, filter: combinedFilter }),
                    isEligibleHit,
                  )),
                );
              }
            }),
          );
        }
      }

      const semanticConfig = typeof config.semanticRecall === 'object' ? config.semanticRecall : undefined;
      const threshold = semanticConfig?.threshold;
      // A branch recall may reach ancestor threads on the branch's path, so the scope guard admits
      // any of those; everything else must belong to the recalled thread.
      const reachableThreadIds = semanticBranchSegments
        ? new Set(semanticBranchSegments.map(segment => segment.thread.id))
        : undefined;
      // Check each hit's scope as well as the store's filter, so a store that drops or misapplies
      // filters cannot bring other threads' or resources' messages into recall.
      const filteredVectorResults = vectorResults.filter(
        r =>
          (threshold === undefined || r.score >= threshold) &&
          (resourceScope
            ? r.metadata?.resource_id === resourceId
            : reachableThreadIds
              ? reachableThreadIds.has(r.metadata?.thread_id)
              : r.metadata?.thread_id === threadId),
      );

      // Get raw messages from storage
      const include = filteredVectorResults.map(r => ({
        id: r.metadata?.message_id,
        threadId: r.metadata?.thread_id,
        withNextMessages:
          typeof vectorConfig.messageRange === 'number' ? vectorConfig.messageRange : vectorConfig.messageRange.after,
        withPreviousMessages:
          typeof vectorConfig.messageRange === 'number' ? vectorConfig.messageRange : vectorConfig.messageRange.before,
      }));

      let rawMessages: MastraDBMessage[];
      let resultPage: number;
      let resultPerPage: number | false;
      let total: number;
      let hasMore: boolean;

      if (shouldUseTokenLoader) {
        const thread = validatedThread ?? (await memoryStore.getThreadById({ threadId, resourceId }));
        const storedBoundary = getMemoryTokenBoundary(thread);
        const boundary =
          storedBoundary !== undefined &&
          storedBoundary.maxTokens === history.maxTokens &&
          storedBoundary.atMaxRemoveTokens === history.atMaxRemoveTokens
            ? storedBoundary
            : undefined;
        const branchAwareMemoryStore = new Proxy(memoryStore, {
          get(target, property, receiver) {
            if (property === 'listMessages') {
              return (input: StorageListMessagesInput) => queryThreadMessages(target, input);
            }
            const value = Reflect.get(target, property, receiver);
            return typeof value === 'function' ? value.bind(target) : value;
          },
        });
        const loaded = await loadMessageHistory({
          storage: branchAwareMemoryStore,
          threadId,
          resourceId,
          boundary,
          filter,
          maxMessages: history.maxMessages,
          maxTokens: history.maxTokens,
          atMaxRemoveTokens: history.atMaxRemoveTokens,
          tokenCounter: new TokenCounter(),
          initialTokens: 24,
        });
        rawMessages = loaded.messages;

        if (include.length) {
          const semanticMessages = await queryThreadMessages(memoryStore, {
            threadId,
            resourceId,
            perPage: 0,
            include,
            includeTotal: false,
          });
          rawMessages = new MessageList({ threadId, resourceId })
            .add(rawMessages, 'memory')
            .add(
              semanticMessages.messages.filter(message => !boundary || isAfterMemoryTokenBoundary(message, boundary)),
              'memory',
            )
            .get.all.db();
        }

        resultPage = 0;
        resultPerPage = history.maxMessages ?? false;
        total = rawMessages.length;
        hasMore = false;
      } else {
        // When history is disabled by config, use perPage: 0 so only semantic recall
        // include results are returned (not the full message history)
        const effectivePerPage = historyDisabledByConfig ? 0 : perPage;
        const paginatedResult = await queryThreadMessages(memoryStore, {
          threadId,
          resourceId,
          perPage: effectivePerPage,
          page,
          orderBy: effectiveOrderBy,
          filter,
          ...(includeTotal !== undefined ? { includeTotal } : {}),
          ...(include.length ? { include } : {}),
        });
        // Reverse to restore chronological order if we queried DESC to get newest messages
        rawMessages = shouldGetNewestAndReverse ? paginatedResult.messages.reverse() : paginatedResult.messages;
        ({ total, page: resultPage, perPage: resultPerPage, hasMore } = paginatedResult);
      }

      // The stored message is the authority on where it lives: drop any recalled message, or
      // context neighbour, that the vector hit's metadata placed in scope but storage does not.
      if (include.length) {
        rawMessages = rawMessages.filter(
          message =>
            message.threadId === threadId ||
            (!!message.threadId && reachableThreadIds?.has(message.threadId)) ||
            (resourceScope && message.resourceId === resourceId),
        );
      }

      if (callerInclude?.length) {
        const known = new Set(rawMessages.map(message => message.id));
        const included = await this.readCallerIncludedMessages(memoryStore, threadId, resourceId, callerInclude);
        rawMessages = [...rawMessages, ...included.filter(message => !known.has(message.id))];
      }

      const list = new MessageList({ threadId, resourceId }).add(rawMessages, 'memory');

      // Always return mastra-db format (V2)
      const messages = filterSystemReminderMessages(list.get.all.db(), includeSystemReminders, hideSignals);
      const recallResult = { messages, usage, total, page: resultPage, perPage: resultPerPage, hasMore };

      span?.end({
        output: { success: true },
        attributes: {
          messageCount: messages.length,
          embeddingTokens: usage?.tokens,
          vectorResultCount: vectorResults.length,
        },
      });

      return recallResult;
    } catch (error) {
      span?.error({ error: error as Error, endSpan: true });
      throw error;
    }
  }

  // These locks coordinate Memory instances in this process only. Adapters must provide durable
  // transactions or row locks when branch mutations can race across processes.
  private static readonly branchMutationMutexes = new Map<string, Mutex>();
  private static readonly BRANCH_ID_COLLISION_RETRIES = 5;

  private async withBranchMutationLocks<T>(keys: string[], operation: () => Promise<T>): Promise<T> {
    const uniqueKeys = [...new Set(keys)].sort();
    const acquired: Array<{ mutex: Mutex; release: () => void }> = [];
    try {
      for (const key of uniqueKeys) {
        const mutex = Memory.branchMutationMutexes.get(key) ?? new Mutex();
        Memory.branchMutationMutexes.set(key, mutex);
        acquired.push({ mutex, release: await mutex.acquire() });
      }
      return await operation();
    } finally {
      for (const entry of acquired.reverse()) entry.release();
      for (const key of uniqueKeys) {
        const mutex = Memory.branchMutationMutexes.get(key);
        if (mutex && !mutex.isLocked()) Memory.branchMutationMutexes.delete(key);
      }
    }
  }

  private async getBranchMutationThreadLockKeys(
    memoryStore: MemoryStorage,
    targetThreadIds: Iterable<string | undefined>,
  ): Promise<string[]> {
    const lineage = new Map<string, Pick<StorageThreadType, 'id' | 'resourceId'> | null>();
    for (const targetThreadId of new Set([...targetThreadIds].filter((id): id is string => Boolean(id)))) {
      let currentId: string | undefined = targetThreadId;
      while (currentId && !lineage.has(currentId)) {
        const current = await memoryStore.getThreadById({ threadId: currentId });
        lineage.set(currentId, current);
        currentId = current ? parseThreadBranchMetadata(current)?.parentThreadId : undefined;
      }
    }

    const lockIds = new Set(lineage.keys());
    for (const thread of lineage.values()) {
      if (!thread) continue;
      for (const child of await listChildThreads(memoryStore, thread)) {
        parseThreadBranchMetadata(child);
        lockIds.add(child.id);
      }
    }

    return [...lockIds].map(id => `thread:${id}`);
  }

  private async validateCanonicalPersistedMessages(
    memoryStore: MemoryStorage,
    validatedMessages: MastraDBMessage[],
    existingById: Map<string, MastraDBMessage>,
    persistedMessages: MastraDBMessage[],
  ): Promise<void> {
    const validatedById = new Map(validatedMessages.map(message => [message.id, message]));
    const returnedIds = persistedMessages.map(message => message.id);
    const returnedIdSet = new Set(returnedIds);
    const canonicalMessagesAreValid =
      persistedMessages.length === validatedMessages.length &&
      returnedIdSet.size === validatedById.size &&
      [...validatedById.keys()].every(messageId => returnedIdSet.has(messageId)) &&
      persistedMessages.every(message => {
        const validated = validatedById.get(message.id);
        return (
          validated &&
          message.threadId === validated.threadId &&
          message.resourceId === validated.resourceId &&
          message.createdAt.getTime() === validated.createdAt.getTime()
        );
      });
    if (canonicalMessagesAreValid) return;

    const cleanupErrors: unknown[] = [];
    const newMessageIds = [
      ...new Set([
        ...validatedMessages.filter(message => !existingById.has(message.id)).map(message => message.id),
        ...returnedIds.filter(messageId => !validatedById.has(messageId)),
      ]),
    ];
    const existingMessages = validatedMessages
      .map(message => existingById.get(message.id))
      .filter((message): message is MastraDBMessage => Boolean(message));
    if (newMessageIds.length > 0) {
      try {
        await memoryStore.deleteMessages(newMessageIds);
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (existingMessages.length > 0) {
      try {
        await memoryStore.saveMessages({ messages: existingMessages });
      } catch (cleanupError) {
        cleanupErrors.push(cleanupError);
      }
    }
    if (cleanupErrors.length > 0) {
      throw new Error('Storage returned invalid canonical message identities and rollback failed.');
    }
    throw createThreadBranchError(
      'BRANCH_MUTATION_CONFLICT',
      'Storage cannot change message identity, ownership, or timestamps during persistence.',
    );
  }

  private async withValidatedMessageMutation<T>(
    memoryStore: MemoryStorage,
    messages: MastraDBMessage[],
    operation: MessageMutationOperation<T>,
    generated: GeneratedMessages = { ids: [] },
    threadToCreate?: StorageThreadType,
    requireThreadCreation = false,
  ): Promise<T> {
    // Everything the attempt outside the branch tree does not apply takes the general path below: batches
    // in a branch tree, batches that do not fit that attempt, and thread creation, done under the locks.
    let foundBranchTree: { existingMessages: MastraDBMessage[] } | undefined;
    if (!threadToCreate) {
      const attempt = await this.mutateThreadsOutsideBranchTree(memoryStore, messages, operation, generated);
      if (attempt.kind === 'applied') return attempt.result;
      if (attempt.kind === 'found-branch-tree') foundBranchTree = attempt;
    }

    let lockScope: LockScope;
    if (foundBranchTree) {
      // The attempt read the stored rows under its locks and saw the branch tree, so nothing is read again here.
      const { existingMessages } = foundBranchTree;
      const ownerThreadIds = this.ownerThreadIds(messages, existingMessages, threadToCreate);
      lockScope = { existingMessages, ownerThreadIds, touchesBranchTree: true };
    } else {
      lockScope = await this.readLockScope(memoryStore, messages, threadToCreate);
    }
    const branchTreeLockKeys = lockScope.touchesBranchTree
      ? await this.getBranchMutationThreadLockKeys(memoryStore, lockScope.ownerThreadIds)
      : [];
    const createdThreadLockKeys = threadToCreate ? [`thread:${threadToCreate.id}`] : [];
    const keys = [...branchTreeLockKeys, ...createdThreadLockKeys, ...this.messageLockKeys(messages)];
    const initialExistingById = new Map(lockScope.existingMessages.map(message => [message.id, message]));
    return this.withBranchMutationLocks(keys, async () => {
      const threadById = await this.loadThreadsById(memoryStore, lockScope.ownerThreadIds);
      if (
        !threadToCreate &&
        generated.ids.length === 0 &&
        !(await this.anyThreadInBranchTree(memoryStore, threadById))
      ) {
        return operation(messages, initialExistingById);
      }
      const shouldCreateThread = Boolean(threadToCreate && !threadById.has(threadToCreate.id));
      if (threadToCreate) {
        const existingThread = threadById.get(threadToCreate.id);
        assertNoReservedThreadBranchMetadata(threadToCreate.metadata, existingThread?.metadata);
        if (existingThread && requireThreadCreation) {
          throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'A thread with the requested ID already exists.');
        }
        if (!existingThread) threadById.set(threadToCreate.id, threadToCreate);
      }
      // A message is referenced by a ready branch when it sorts at or before that branch's branch
      // point; only the owner's direct ready branches carry branch points into the owner thread.
      const readyChildBranchPoints = new Map<string, InternalThreadBranchMetadata[]>();
      for (const owner of threadById.values()) {
        if (owner === threadToCreate && shouldCreateThread) {
          readyChildBranchPoints.set(owner.id, []);
          continue;
        }
        const children = await listChildThreads(memoryStore, owner, 'ready');
        readyChildBranchPoints.set(
          owner.id,
          children.map(child => parseThreadBranchMetadata(child)!),
        );
      }
      const refreshedMessages = await memoryStore.listMessagesById({ messageIds: messages.map(message => message.id) });
      const existingById = new Map(refreshedMessages.messages.map(message => [message.id, message]));
      const validatedMessages = await this.validateMessageMutation({
        memoryStore,
        messages,
        generated,
        threadById,
        readyChildBranchPoints,
        existingById,
      });

      if (!shouldCreateThread || !threadToCreate) return operation(validatedMessages, existingById);
      const workingMemoryValue = threadToCreate.metadata?.workingMemory;
      const workingMemoryConfig = this.getMergedThreadConfig({}).workingMemory;
      const initializesResourceWorkingMemory =
        typeof workingMemoryValue === 'string' &&
        Boolean(threadToCreate.resourceId) &&
        Boolean(workingMemoryConfig?.enabled) &&
        workingMemoryConfig?.scope !== 'thread';
      const previousResource = initializesResourceWorkingMemory
        ? await memoryStore.getResourceById({ resourceId: threadToCreate.resourceId! })
        : null;
      await memoryStore.saveThread({ thread: threadToCreate });
      const createdMessageIds = validatedMessages
        .filter(message => message.threadId === threadToCreate.id && !existingById.has(message.id))
        .map(message => message.id);
      try {
        const result = await operation(validatedMessages, existingById);
        if (typeof workingMemoryValue === 'string' && threadToCreate.resourceId) {
          await this.handleWorkingMemoryFromMetadata({
            workingMemory: workingMemoryValue,
            resourceId: threadToCreate.resourceId,
          });
        }
        return result;
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        if (createdMessageIds.length > 0) {
          try {
            await memoryStore.deleteMessages(createdMessageIds);
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (previousResource && threadToCreate.resourceId) {
          try {
            await memoryStore.updateResource({
              resourceId: threadToCreate.resourceId,
              workingMemory: previousResource.workingMemory,
            });
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        try {
          await memoryStore.deleteThread({ threadId: threadToCreate.id });
        } catch (cleanupError) {
          cleanupErrors.push(cleanupError);
        }
        if (cleanupErrors.length > 0) {
          throw new Error(`Atomic thread creation failed and could not be fully rolled back: ${String(error)}`, {
            cause: error,
          });
        }
        throw error;
      }
    });
  }

  /**
   * The unlocked reads that choose a mutation's locks: the stored rows, the threads the mutation touches, and
   * whether any of them is in a branch tree.
   */
  private async readLockScope(
    memoryStore: MemoryStorage,
    messages: MastraDBMessage[],
    threadToCreate: StorageThreadType | undefined,
  ): Promise<LockScope> {
    const stored = await memoryStore.listMessagesById({ messageIds: messages.map(message => message.id) });
    const ownerThreadIds = this.ownerThreadIds(messages, stored.messages, threadToCreate);
    const owners = await this.loadThreadsById(memoryStore, ownerThreadIds);
    const touchesBranchTree = await this.anyThreadInBranchTree(memoryStore, owners);
    return { existingMessages: stored.messages, ownerThreadIds, touchesBranchTree };
  }

  /** The threads a mutation touches: those it writes to, those its stored rows are in, and one it creates. */
  private ownerThreadIds(
    messages: MastraDBMessage[],
    existingMessages: MastraDBMessage[],
    threadToCreate: StorageThreadType | undefined,
  ): string[] {
    const threadIds = new Set<string>();
    for (const message of [...messages, ...existingMessages]) {
      if (message.threadId) threadIds.add(message.threadId);
    }
    if (threadToCreate?.id) threadIds.add(threadToCreate.id);
    return [...threadIds];
  }

  private async loadThreadsById(
    memoryStore: MemoryStorage,
    threadIds: string[],
  ): Promise<Map<string, StorageThreadType>> {
    const byId = new Map<string, StorageThreadType>();
    for (const threadId of threadIds) {
      const thread = await memoryStore.getThreadById({ threadId });
      if (thread) byId.set(thread.id, thread);
    }
    return byId;
  }

  /**
   * Only the threads a mutation touches, and their direct branches, decide whether it touches the branch
   * tree; the rest of the resource is never read.
   */
  private async anyThreadInBranchTree(memoryStore: MemoryStorage, threads: Map<string, StorageThreadType>) {
    for (const thread of threads.values()) {
      if (parseThreadBranchMetadata(thread) || (await hasChildThread(memoryStore, thread))) return true;
    }
    return false;
  }

  private messageLockKeys(messages: MastraDBMessage[]): string[] {
    const keys: string[] = [];
    for (const message of messages) {
      keys.push(`message:${message.id}`);
      if (message.threadId) keys.push(`thread:${message.threadId}`);
    }
    return keys;
  }

  /**
   * Runs a mutation of threads outside any branch tree under their message and thread locks alone.
   * Branch creation takes the source thread's lock too, so the threads, their branches and the stored rows
   * are read under that lock: a branch created before it is seen here, and one created after it sees the
   * written rows. Nothing is written when a thread is in a branch tree or the batch does not fit this path.
   */
  private async mutateThreadsOutsideBranchTree<T>(
    memoryStore: MemoryStorage,
    messages: MastraDBMessage[],
    operation: MessageMutationOperation<T>,
    generated: GeneratedMessages,
  ): Promise<OutsideBranchTreeAttempt<T>> {
    const owners = this.ownersClaimedByMessages(messages);
    if (!owners) return NOT_ELIGIBLE;

    return this.withBranchMutationLocks(this.messageLockKeys(messages), async () => {
      const { ownerStates, storedRows } = await this.readOwnersAndStoredRows(memoryStore, owners, messages);
      const threadById = this.ownerThreadsStoredAsClaimed(ownerStates);
      if (!threadById) return NOT_ELIGIBLE;
      if (!this.storedRowsStayInWrittenThreads(storedRows, threadById, messages)) return NOT_ELIGIBLE;
      // Branches are checked before branch metadata, so corrupt metadata throws only when no owner has a branch.
      const ownerHasBranches = ownerStates.some(owner => owner.hasBranches);
      if (ownerHasBranches || [...threadById.values()].some(thread => parseThreadBranchMetadata(thread) !== null)) {
        return { kind: 'found-branch-tree', existingMessages: storedRows };
      }

      const existingById = new Map(storedRows.map(message => [message.id, message]));
      if (generated.ids.length === 0) {
        const result = await operation(messages, existingById);
        return { kind: 'applied', result };
      }
      const validatedMessages = await this.validateMessageMutation({
        memoryStore,
        messages,
        generated,
        threadById,
        readyChildBranchPoints: new Map(), // no thread here has a branch
        existingById,
      });
      const result = await operation(validatedMessages, existingById);
      return { kind: 'applied', result };
    });
  }

  /**
   * Each thread the batch writes to, with the resource its messages claim, or `undefined` when the batch does
   * not fit the path outside the branch tree: a message without an id, thread or resource, or one thread's
   * messages claiming two resources.
   */
  private ownersClaimedByMessages(messages: MastraDBMessage[]): ClaimedOwner[] | undefined {
    const resourceIdByThread = new Map<string, string>();
    for (const message of messages) {
      if (!message.id || !message.threadId || !message.resourceId) return undefined;
      const claimed = resourceIdByThread.get(message.threadId);
      if (claimed !== undefined && claimed !== message.resourceId) return undefined;
      resourceIdByThread.set(message.threadId, message.resourceId);
    }
    return [...resourceIdByThread].map(([id, resourceId]) => ({ id, resourceId }));
  }

  /** Each owner thread and whether it has branches, and the stored rows: independent reads sent together. */
  private async readOwnersAndStoredRows(
    memoryStore: MemoryStorage,
    owners: ClaimedOwner[],
    messages: MastraDBMessage[],
  ) {
    const readOwner = async (owner: ClaimedOwner) => {
      const [thread, hasBranches] = await Promise.all([
        memoryStore.getThreadById({ threadId: owner.id }),
        hasChildThread(memoryStore, owner),
      ]);
      return { ...owner, thread, hasBranches };
    };
    const [ownerStates, stored] = await Promise.all([
      Promise.all(owners.map(readOwner)),
      memoryStore.listMessagesById({ messageIds: messages.map(message => message.id) }),
    ]);
    return { ownerStates, storedRows: stored.messages };
  }

  /**
   * The owner threads by ID when each is stored under the resource its messages claim. Branches were looked up
   * under that resource, so the lookup only counts for a thread stored there.
   */
  private ownerThreadsStoredAsClaimed(
    ownerStates: Array<ClaimedOwner & { thread: StorageThreadType | null }>,
  ): Map<string, StorageThreadType> | undefined {
    const threadById = new Map<string, StorageThreadType>();
    for (const owner of ownerStates) {
      if (!owner.thread || owner.thread.resourceId !== owner.resourceId) return undefined;
      threadById.set(owner.thread.id, owner.thread);
    }
    return threadById;
  }

  /**
   * Whether every stored row is in a thread being written, or in the signal queue of the thread its message is
   * saved to. A row elsewhere means the mutation moves it between threads, which this path does not handle.
   */
  private storedRowsStayInWrittenThreads(
    storedRows: MastraDBMessage[],
    threadById: Map<string, StorageThreadType>,
    messages: MastraDBMessage[],
  ): boolean {
    const writtenThreadIdByMessageId = new Map(messages.map(message => [message.id, message.threadId!]));
    return storedRows.every(
      row =>
        Boolean(row.threadId) &&
        (threadById.has(row.threadId!) || isOwnQueuedSignalRow(row, writtenThreadIdByMessageId.get(row.id)!)),
    );
  }

  // An earlier save may have shifted a reply past the branch point without changing its live timestamp.
  private async branchReplyFloor(memoryStore: MemoryStorage, threadId: string, start: Date): Promise<number> {
    const limit = 64;
    const { messages, hasMore } = await memoryStore.listMessages({
      threadId,
      page: 0,
      perPage: limit,
      includeTotal: false,
      filter: { dateRange: { start } },
      orderBy: { field: 'createdAt', direction: 'DESC' },
    });
    // A full page can hide a shifted reply. Append after the newest row instead of paging
    // through signals. On a complete, shorter page only replies constrain the next reply.
    const floor = hasMore || messages.length >= limit ? messages[0] : messages.find(row => row.role === 'assistant');
    return floor ? new Date(floor.createdAt).getTime() : -Infinity;
  }

  private async validateMessageMutation({
    memoryStore,
    messages,
    generated: { ids: generatedMessageIds, timestampSource },
    threadById,
    readyChildBranchPoints,
    existingById,
  }: {
    memoryStore: MemoryStorage;
    messages: MastraDBMessage[];
    generated: GeneratedMessages;
    threadById: Map<string, StorageThreadType>;
    /** The branch points of each thread's ready branches; rows at or before one are referenced. */
    readyChildBranchPoints: Map<string, InternalThreadBranchMetadata[]>;
    existingById: Map<string, MastraDBMessage>;
  }): Promise<MastraDBMessage[]> {
    const generatedIds = new Set(generatedMessageIds);
    const mixedTrustedBatch = generatedIds.size > 0 && generatedIds.size < messages.length;
    const latestTupleByThread = new Map<string, { createdAt: Date; id: string }>();
    const latestGeneratedTupleByThread = new Map<string, { createdAt: Date; id: string }>();
    const storedTailByThread = new Map<string, number>();
    const checkedBranchReplies = new Set<string>();
    const listedTimesByThread = new Map<string, Set<number>>();
    const validatedMessages: MastraDBMessage[] = [];

    for (const inputMessage of messages) {
      let message = inputMessage;
      if (!message.id || !message.threadId) {
        throw createThreadBranchError('BRANCH_INVALID_REQUEST', 'Branch-tree messages require IDs and thread IDs.');
      }
      const owner = threadById.get(message.threadId);
      const ownerBranch = owner ? parseThreadBranchMetadata(owner) : null;
      if (ownerBranch?.state === 'pending') {
        throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
      }
      if (!owner || owner.resourceId !== message.resourceId) {
        throw createThreadBranchError(
          'BRANCH_MUTATION_CONFLICT',
          'A message cannot change thread or resource ownership.',
        );
      }
      const stored = existingById.get(message.id);
      // A queued signal row moving into its own thread is new to that thread, not a moved message.
      const existing = stored && isOwnQueuedSignalRow(stored, message.threadId) ? undefined : stored;
      if (existing && (existing.threadId !== message.threadId || existing.resourceId !== message.resourceId)) {
        throw createThreadBranchError(
          'BRANCH_MUTATION_CONFLICT',
          'A message cannot change thread or resource ownership.',
        );
      }

      const ownerReadyChildren = readyChildBranchPoints.get(message.threadId) ?? [];
      const participatesInBranchTree = Boolean(ownerBranch) || ownerReadyChildren.length > 0;
      const existingGenerated = generatedIds.has(message.id) && existing;
      if (generatedIds.has(message.id)) {
        if (existing) {
          message = { ...message, createdAt: existing.createdAt };
        } else if (participatesInBranchTree || mixedTrustedBatch || timestampSource === 'server') {
          // Only a message list records when a reply started relative to later signals. Server defaults
          // must append even when the entire request lacks timestamps and the stored clock is ahead.
          let branchPointTime = ownerBranch ? ownerBranch.branchPointCreatedAt.getTime() : -Infinity;
          for (const child of ownerReadyChildren) {
            branchPointTime = Math.max(branchPointTime, child.branchPointCreatedAt.getTime());
          }
          let time = message.createdAt.getTime();
          if (timestampSource !== 'message-list' || time <= branchPointTime) {
            if (!storedTailByThread.has(message.threadId)) {
              const tail = await memoryStore.listMessages({
                threadId: message.threadId,
                page: 0,
                perPage: 1,
                orderBy: { field: 'createdAt', direction: 'DESC' },
              });
              const latest = tail.messages[0];
              storedTailByThread.set(message.threadId, latest ? new Date(latest.createdAt).getTime() : -Infinity);
            }
            const listedBefore = latestTupleByThread.get(message.threadId)?.createdAt.getTime() ?? -Infinity;
            time = Math.max(
              time,
              Math.max(branchPointTime, storedTailByThread.get(message.threadId)!, listedBefore) + 1,
            );
          } else if (participatesInBranchTree && Number.isFinite(time) && !checkedBranchReplies.has(message.threadId)) {
            const floor = await this.branchReplyFloor(memoryStore, message.threadId, message.createdAt);
            time = Math.max(time, floor + 1);
            checkedBranchReplies.add(message.threadId);
          }
          const generatedBefore = latestGeneratedTupleByThread.get(message.threadId)?.createdAt.getTime() ?? -Infinity;
          time = Math.max(time, generatedBefore + 1);
          // On a shared time the ids decide the order, so step past the rows listed before this one.
          // Only safe integers advance by exactly one millisecond. Reject invalid dates below.
          while (Number.isSafeInteger(time) && listedTimesByThread.get(message.threadId)?.has(time)) time++;
          if (time !== message.createdAt.getTime()) message = { ...message, createdAt: new Date(time) };
        }
      }

      // An earlier mixed save may have moved a stored row; a later copy of it can still carry its
      // old timestamp. Keep the stored one, since some adapters overwrite it and others ignore it.
      if (existing && mixedTrustedBatch && !generatedIds.has(message.id)) {
        message = { ...message, createdAt: existing.createdAt };
      }

      if (!Number.isFinite(message.createdAt.getTime())) {
        throw createThreadBranchError('BRANCH_INVALID_REQUEST', 'Message createdAt must be a valid date.');
      }

      const previousAccepted = latestTupleByThread.get(message.threadId!);
      const previousGenerated = latestGeneratedTupleByThread.get(message.threadId!);
      // A row re-saved at its stored timestamp keeps its stored place, which generated-message
      // normalization may already have put before a generated row from an earlier save.
      const unchangedStoredRow =
        existing && new Date(existing.createdAt).getTime() === new Date(message.createdAt).getTime();
      // Only a generated row's place depends on the rows before it, so a row the caller lists after a
      // generated row must sort after it. Other rows may be out of order with each other, as they may
      // in a batch without generated rows: a signal anchored before another input row is one.
      if (
        !generatedIds.has(message.id) &&
        !unchangedStoredRow &&
        mixedTrustedBatch &&
        previousGenerated &&
        compareMessageTuples(message, previousGenerated) <= 0
      ) {
        throw createThreadBranchError(
          'BRANCH_MUTATION_CONFLICT',
          'A mixed generated-message batch must preserve same-thread tuple order.',
        );
      }
      if (
        !previousAccepted ||
        (!existingGenerated && compareMessageTuples(message, previousAccepted) > 0) ||
        (existingGenerated && compareMessageTuples(existing!, previousAccepted) > 0)
      ) {
        const watermark = existingGenerated ? existing! : message;
        latestTupleByThread.set(message.threadId!, { createdAt: new Date(watermark.createdAt), id: watermark.id });
      }
      if (generatedIds.has(message.id)) {
        const generatedTuple = existingGenerated ? existing! : message;
        if (!previousGenerated || compareMessageTuples(generatedTuple, previousGenerated) > 0) {
          latestGeneratedTupleByThread.set(message.threadId!, {
            createdAt: new Date(generatedTuple.createdAt),
            id: generatedTuple.id,
          });
        }
      }

      const listedTimes = listedTimesByThread.get(message.threadId!) ?? new Set<number>();
      listedTimesByThread.set(message.threadId!, listedTimes.add(message.createdAt.getTime()));

      if (ownerBranch) {
        const lowerBound = {
          createdAt: ownerBranch.branchPointCreatedAt,
          id: ownerBranch.branchPointMessageId,
        };
        if (compareMessageTuples(message, lowerBound) <= 0) {
          throw createThreadBranchError(
            'BRANCH_MUTATION_CONFLICT',
            'A branch-owned message must sort after its branch point.',
          );
        }
      }

      for (const descendantEdge of ownerReadyChildren) {
        const cutoff = {
          createdAt: descendantEdge.branchPointCreatedAt,
          id: descendantEdge.branchPointMessageId,
        };
        const existingWasReferenced = existing ? compareMessageTuples(existing, cutoff) <= 0 : false;
        const resultWouldBeReferenced = compareMessageTuples(message, cutoff) <= 0;
        if (
          (existingWasReferenced && !isDeepStrictEqual(existing, message)) ||
          (!existingWasReferenced && resultWouldBeReferenced)
        ) {
          throw createThreadBranchError(
            'BRANCH_MUTATION_CONFLICT',
            'A message mutation cannot rewrite a referenced branch prefix.',
          );
        }
      }
      validatedMessages.push(message);
    }
    return validatedMessages;
  }

  private async assertMessagesCanBeDeleted(memoryStore: MemoryStorage, messages: MastraDBMessage[]): Promise<void> {
    // A message is part of a ready branch's shared prefix when its thread has a ready direct
    // branch whose branch point sorts at or after it.
    const branchPointsByThread = new Map<string, InternalThreadBranchMetadata[]>();
    for (const message of messages) {
      if (!message.threadId || branchPointsByThread.has(message.threadId)) continue;
      const thread = await memoryStore.getThreadById({ threadId: message.threadId });
      branchPointsByThread.set(
        message.threadId,
        thread
          ? (await listChildThreads(memoryStore, thread, 'ready')).map(child => parseThreadBranchMetadata(child)!)
          : [],
      );
    }
    for (const message of messages) {
      const branchPoints = message.threadId ? (branchPointsByThread.get(message.threadId) ?? []) : [];
      if (
        branchPoints.some(
          branch =>
            compareMessageTuples(message, {
              createdAt: branch.branchPointCreatedAt,
              id: branch.branchPointMessageId,
            }) <= 0,
        )
      ) {
        throw createThreadBranchError(
          'BRANCH_MUTATION_CONFLICT',
          'Referenced branch-prefix messages cannot be deleted.',
        );
      }
    }
  }

  private async getRawThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    const memoryStore = await this.getMemoryStore();
    return memoryStore.getThreadById({ threadId, resourceId });
  }

  async getThreadById({
    threadId,
    resourceId,
  }: {
    threadId: string;
    resourceId?: string;
  }): Promise<StorageThreadType | null> {
    const thread = await this.getRawThreadById({ threadId, resourceId });
    if (!thread) return null;
    const rawBranch = thread.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY];
    if (rawBranch && typeof rawBranch === 'object' && (rawBranch as Record<string, unknown>).state === 'pending') {
      return null;
    }
    return sanitizeThread(thread);
  }

  async listThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    const result = await this.listVisibleRawThreads(args);
    return { ...result, threads: result.threads.map(sanitizeThread) };
  }

  // No `override` keyword: older `@mastra/core` versions in the peer range do not declare this
  // method on `MastraMemory`, and this source has to compile against them too.
  protected async __mastraListThreadsWithBranchState(
    args: StorageListThreadsInput,
  ): Promise<StorageListThreadsOutput & { branchedThreadIds?: string[] }> {
    if (
      this.listThreads !== Memory.prototype.listThreads ||
      this.getBranchHistory !== Memory.prototype.getBranchHistory ||
      this.__mastraGetThreadBranchAuthorizationCandidates !==
        Memory.prototype.__mastraGetThreadBranchAuthorizationCandidates
    ) {
      // A subclass customizes listing or lineage; keep its results and let callers treat every row as branched.
      return { ...(await this.listThreads(args)), branchedThreadIds: undefined };
    }
    const result = await this.listVisibleRawThreads(args);
    const branchedThreadIds = result.threads
      .filter(thread =>
        MASTRA_THREAD_BRANCH_METADATA_KEYS.some(
          key => thread.metadata && Object.prototype.hasOwnProperty.call(thread.metadata, key),
        ),
      )
      .map(thread => thread.id);
    return { ...result, threads: result.threads.map(sanitizeThread), branchedThreadIds };
  }

  /** Lists the caller's page with pending branches hidden, returning raw rows that still carry branch metadata. */
  private async listVisibleRawThreads(args: StorageListThreadsInput): Promise<StorageListThreadsOutput> {
    assertNoReservedThreadBranchMetadata(args.filter?.metadata);
    const page = args.page ?? 0;
    const perPage = args.perPage ?? 100;
    if (!Number.isInteger(page) || page < 0) {
      throw new Error('page must be >= 0');
    }
    if (perPage !== false && (!Number.isInteger(perPage) || perPage < 0)) {
      throw new Error('perPage must be >= 0');
    }

    const memoryStore = await this.getMemoryStore();
    const isVisible = (thread: StorageThreadType) => {
      const rawBranch = thread.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY];
      return !(
        rawBranch &&
        typeof rawBranch === 'object' &&
        (rawBranch as Record<string, unknown>).state === 'pending'
      );
    };
    if (perPage === false) {
      const result = await memoryStore.listThreads({ ...args, page: 0, perPage: false });
      const threads = result.threads.filter(isVisible);
      return { threads, total: threads.length, page, perPage, hasMore: false };
    }

    // Pending branches are hidden. They exist only while branchThread runs, or after it crashed,
    // so listing them with the caller's filter is a short read. None (the usual case) means the
    // store's own page is already the right one.
    const listPending = async () =>
      (
        await memoryStore.listThreads({
          ...args,
          filter: {
            ...args.filter,
            metadata: { ...args.filter?.metadata, [MASTRA_THREAD_BRANCH_STATE_METADATA_KEY]: 'pending' },
          },
          page: 0,
          perPage: false,
        })
      ).threads;
    const pendingBefore = await listPending();
    if (pendingBefore.length === 0) {
      const result = await memoryStore.listThreads({ ...args, page, perPage });
      const threads = result.threads.filter(isVisible);
      return { threads, total: result.total, page, perPage, hasMore: result.hasMore };
    }

    // Visible row N sits at store row N plus the pending rows before it, so the page's rows are
    // within store rows [offset, offset + perPage + pending). Read one store page that covers them.
    // Pending state inside that read is exact; rows outside it are placed by (sort field, id).
    const offset = page * perPage;
    const read = coveringStorePage(offset, perPage + pendingBefore.length);
    const window = await memoryStore.listThreads({ ...args, ...read });
    const windowStart = read.page * read.perPage;
    const windowIds = new Set(window.threads.map(thread => thread.id));
    let outside = pendingBefore.filter(thread => !windowIds.has(thread.id));
    if (outside.length > 0) {
      // A branch only leaves pending, so one pending before and after the read was pending during it.
      const stillPending = new Set((await listPending()).map(thread => thread.id));
      outside = outside.filter(thread => stillPending.has(thread.id));
    }
    const compare = threadListComparator(args.orderBy);
    const first = window.threads[0];
    const last = window.threads[window.threads.length - 1];
    const pendingBeforeWindow = outside.filter(thread => !first || compare(thread, first) < 0).length;
    const pendingAfterWindow = last ? outside.filter(thread => compare(thread, last) > 0).length : 0;
    const visible = window.threads.filter(isVisible);
    const pendingInWindow = window.threads.length - visible.length;
    const skip = offset - (windowStart - pendingBeforeWindow);
    const threads = visible.slice(skip, skip + perPage);
    const total = Math.max(0, window.total - pendingInWindow - pendingBeforeWindow - pendingAfterWindow);
    return { threads, total, page, perPage, hasMore: offset + threads.length < total };
  }

  private async handleWorkingMemoryFromMetadata({
    workingMemory,
    resourceId,
    memoryConfig,
  }: {
    workingMemory: string;
    resourceId: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<void> {
    const config = this.getMergedThreadConfig(memoryConfig || {});

    if (config.workingMemory?.enabled) {
      const scope = config.workingMemory.scope || 'resource';

      // For resource scope, update the resource's working memory
      if (scope === 'resource' && resourceId) {
        const memoryStore = await this.getMemoryStore();
        await memoryStore.updateResource({
          resourceId,
          workingMemory,
        });
      }
      // For thread scope, the metadata is already saved with the thread
    }
  }

  async saveThread({
    thread,
    memoryConfig,
  }: {
    thread: StorageThreadType;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStore = await this.getMemoryStore();
    return this.withBranchMutationLocks(
      await this.getBranchMutationThreadLockKeys(memoryStore, [thread.id]),
      async () => {
        const existing = await memoryStore.getThreadById({ threadId: thread.id });
        assertNoReservedThreadBranchMetadata(thread.metadata, existing?.metadata);
        const existingBranch = existing ? parseThreadBranchMetadata(existing) : null;
        if (existingBranch?.state === 'pending') {
          throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
        }
        const hasDescendants = existing ? await hasChildThread(memoryStore, existing, 'ready') : false;
        if ((existingBranch || hasDescendants) && existing?.resourceId !== thread.resourceId) {
          throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'A branch lineage member cannot change resources.');
        }

        const persistedThread = existingBranch
          ? {
              ...thread,
              metadata: {
                ...thread.metadata,
                ...threadBranchMetadataFields(existingBranch),
              },
            }
          : thread;
        const previousResource =
          typeof thread.metadata?.workingMemory === 'string' && thread.resourceId
            ? await memoryStore.getResourceById({ resourceId: thread.resourceId })
            : null;
        // Outside the try: after a refused save, the cleanup would delete another process's thread.
        const savedThread = await memoryStore.saveThread({ thread: persistedThread });
        try {
          if (typeof thread.metadata?.workingMemory === 'string' && thread.resourceId) {
            await this.handleWorkingMemoryFromMetadata({
              workingMemory: thread.metadata.workingMemory,
              resourceId: thread.resourceId,
              memoryConfig,
            });
          }
          return sanitizeThread(savedThread);
        } catch (error) {
          const cleanupErrors: unknown[] = [];
          try {
            if (existing) await memoryStore.saveThread({ thread: existing });
            else await memoryStore.deleteThread({ threadId: thread.id });
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
          if (previousResource && thread.resourceId) {
            try {
              await memoryStore.updateResource({
                resourceId: thread.resourceId,
                workingMemory: previousResource.workingMemory,
              });
            } catch (cleanupError) {
              cleanupErrors.push(cleanupError);
            }
          }
          if (cleanupErrors.length > 0) {
            throw new Error(`Thread save failed and could not be fully rolled back: ${String(error)}`, {
              cause: error,
            });
          }
          throw error;
        }
      },
    );
  }

  /**
   * Updates a thread's metadata from its latest stored state through the storage's
   * `updateThreadMetadata`, which is atomic on adapters that lock the row (such as `@mastra/pg`).
   * `update` receives the latest thread and returns the metadata patch, or `undefined` to skip.
   * When `getThreadById` or `saveThread` is not Memory's own (a subclass method, a class field, or a
   * method assigned on the instance), it reads and saves the whole thread through them instead,
   * which is not atomic.
   *
   * @returns The saved thread, the unchanged thread when `update` skipped, or `null` when the thread
   * does not exist or belongs to another `resourceId`.
   * @experimental
   */
  // No `override` keyword: older `@mastra/core` versions in the peer range do not declare this
  // method on `MastraMemory`, and this source has to compile against them too.
  async updateThreadMetadata({
    threadId,
    resourceId,
    update,
    memoryConfig,
  }: {
    threadId: string;
    resourceId?: string;
    update: (thread: StorageThreadType) => Record<string, unknown> | undefined;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType | null> {
    // The update must land where this memory's own thread methods read and write. Replacing either
    // may keep or save threads elsewhere, so it goes through them instead, as MastraMemory's default
    // does (not called through `super`, which older cores lack).
    if (this.getThreadById !== Memory.prototype.getThreadById || this.saveThread !== Memory.prototype.saveThread) {
      const thread = await this.getThreadById({ threadId });
      if (!thread || (resourceId !== undefined && thread.resourceId !== resourceId)) return null;
      const patch = update(thread);
      if (!patch) return thread;
      return this.saveThread({
        thread: { ...thread, metadata: { ...thread.metadata, ...patch }, updatedAt: new Date() },
        memoryConfig,
      });
    }
    const memoryStore = await this.getMemoryStore();
    return memoryStore.updateThreadMetadata({ id: threadId, resourceId, update });
  }

  /**
   * Update a thread's title or metadata.
   *
   * Unlike `session.thread.rename()`, this does not pin the title, so
   * Observational Memory may still replace it with an extracted title. To
   * protect a manual rename, set `metadata.titlePinned` to `true`.
   */
  async updateThread({
    id,
    title,
    metadata,
    memoryConfig,
  }: {
    id: string;
    title?: string;
    metadata?: Record<string, unknown>;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStore = await this.getMemoryStore();
    return this.withBranchMutationLocks(await this.getBranchMutationThreadLockKeys(memoryStore, [id]), async () => {
      const existing = await memoryStore.getThreadById({ threadId: id });
      assertNoReservedThreadBranchMetadata(metadata, existing?.metadata);
      const existingBranch = existing ? parseThreadBranchMetadata(existing) : null;
      if (existingBranch?.state === 'pending') {
        throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
      }
      const persistedMetadata =
        metadata === undefined
          ? undefined
          : {
              ...metadata,
              ...(existingBranch ? threadBranchMetadataFields(existingBranch) : {}),
            };
      const previousResource =
        typeof metadata?.workingMemory === 'string' && existing?.resourceId
          ? await memoryStore.getResourceById({ resourceId: existing.resourceId })
          : null;
      try {
        const updatedThread = await memoryStore.patchThread({
          id,
          title,
          metadata: persistedMetadata,
        });
        if (typeof metadata?.workingMemory === 'string' && updatedThread.resourceId) {
          await this.handleWorkingMemoryFromMetadata({
            workingMemory: metadata.workingMemory,
            resourceId: updatedThread.resourceId,
            memoryConfig,
          });
        }
        return sanitizeThread(updatedThread);
      } catch (error) {
        const cleanupErrors: unknown[] = [];
        if (existing) {
          try {
            await memoryStore.saveThread({ thread: existing });
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (previousResource && existing?.resourceId) {
          try {
            await memoryStore.updateResource({
              resourceId: existing.resourceId,
              workingMemory: previousResource.workingMemory,
            });
          } catch (cleanupError) {
            cleanupErrors.push(cleanupError);
          }
        }
        if (cleanupErrors.length > 0) {
          throw new Error(`Thread update failed and could not be fully rolled back: ${String(error)}`, {
            cause: error,
          });
        }
        throw error;
      }
    });
  }

  /**
   * Creates a shared-history child thread. Generic adapters are synchronized only within this
   * Memory instance; concurrent out-of-process source mutation requires adapter-level atomicity.
   */
  public override async branchThread(input: BranchThreadInput): Promise<BranchThreadOutput> {
    return this.branchThreadInternal(input);
  }

  protected override async __mastraInspectThreadBranchState(threadId: string): Promise<{
    state: 'absent' | 'ordinary' | 'pending' | 'ready';
    hasReadyDescendants: boolean;
  }> {
    const memoryStore = await this.getMemoryStore();
    const thread = await memoryStore.getThreadById({ threadId });
    const value = thread?.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY];
    const branch = value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    const state = branch?.state === 'pending' || branch?.state === 'ready' ? branch.state : 'ordinary';
    return {
      state: !thread ? 'absent' : state,
      hasReadyDescendants: thread ? await hasChildThread(memoryStore, thread, 'ready') : false,
    };
  }

  protected override async __mastraGetThreadBranchAuthorizationCandidates(
    threadId: string,
    direction: 'ancestors' | 'children' | 'descendants',
  ): Promise<Array<{ id: string; resourceId?: string }>> {
    const memoryStore = await this.getMemoryStore();
    const rawBranch = (thread: StorageThreadType) => {
      const value = thread.metadata?.[MASTRA_THREAD_BRANCH_METADATA_KEY];
      return value && typeof value === 'object' ? (value as Record<string, unknown>) : null;
    };
    const rawParentId = (thread: StorageThreadType) => {
      const parentThreadId = rawBranch(thread)?.parentThreadId;
      return typeof parentThreadId === 'string' ? parentThreadId : null;
    };
    const selected = await memoryStore.getThreadById({ threadId });
    if (!selected) return [];
    // Ancestors are fetched by id so a parent stored under another resource still reaches
    // authorization; children are queried by their indexed parent key in the parent's resource.
    const candidates = new Map<string, StorageThreadType>([[selected.id, selected]]);
    const queue = [selected];
    while (queue.length > 0) {
      const current = queue.shift()!;
      if (direction === 'ancestors') {
        const parentId = rawParentId(current);
        const parent = parentId ? await memoryStore.getThreadById({ threadId: parentId }) : null;
        if (parent && !candidates.has(parent.id)) {
          candidates.set(parent.id, parent);
          queue.push(parent);
        }
      } else {
        for (const candidate of await listChildThreads(memoryStore, current, 'ready')) {
          if (!candidates.has(candidate.id)) {
            candidates.set(candidate.id, candidate);
            if (direction === 'descendants') queue.push(candidate);
          }
        }
      }
    }
    return [...candidates.values()].map(candidate => ({ id: candidate.id, resourceId: candidate.resourceId }));
  }

  protected override __mastraBranchThreadWithGeneratedId(
    input: BranchThreadInput & { generatedThreadId: string },
  ): Promise<BranchThreadOutput> {
    return this.branchThreadInternal({ ...input, newThreadId: input.generatedThreadId });
  }

  private async branchThreadInternal(input: BranchThreadInput & { newThreadId?: string }): Promise<BranchThreadOutput> {
    if (
      !input ||
      typeof input.threadId !== 'string' ||
      input.threadId.length === 0 ||
      typeof input.branchPointMessageId !== 'string' ||
      input.branchPointMessageId.length === 0 ||
      (input.newThreadId !== undefined && (typeof input.newThreadId !== 'string' || input.newThreadId.length === 0)) ||
      (input.title !== undefined && typeof input.title !== 'string') ||
      (input.metadata !== undefined &&
        (typeof input.metadata !== 'object' || input.metadata === null || Array.isArray(input.metadata)))
    ) {
      throw createThreadBranchError('BRANCH_INVALID_REQUEST', 'Invalid thread branch request.');
    }
    assertNoReservedThreadBranchMetadata(input.metadata);
    if (input.metadata && Object.prototype.hasOwnProperty.call(input.metadata, 'workingMemory')) {
      throw createThreadBranchError(
        'BRANCH_MUTATION_CONFLICT',
        'Branch metadata cannot set workingMemory; Mastra initializes branch working memory.',
      );
    }

    const memoryStore = await this.getMemoryStore();
    const initialLineage = await resolveThreadLineage(memoryStore, input.threadId);
    const initialSource = initialLineage.entries.at(-1)!;
    const initialFork = initialLineage.messages.find(message => message.id === input.branchPointMessageId);
    if (!initialFork) {
      throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
    }
    const lineageSnapshot = initialLineage.entries.map(entry => ({
      thread: structuredClone(entry.thread),
      branch: entry.branch ? serializeThreadBranchMetadata(entry.branch) : null,
    }));
    const forkSnapshot = structuredClone(initialFork);
    const lockKeys = [
      ...initialLineage.entries.map(entry => `thread:${entry.thread.id}`),
      `message:${input.branchPointMessageId}`,
    ];

    const maxAttempts = input.newThreadId ? 1 : Memory.BRANCH_ID_COLLISION_RETRIES;
    for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
      const childThreadId =
        input.newThreadId ??
        this.generateId({
          idType: 'thread',
          source: 'memory',
          resourceId: initialSource.thread.resourceId,
        });
      const result = await this.withBranchMutationLocks([...lockKeys, `thread:${childThreadId}`], async () => {
        if (await memoryStore.getThreadById({ threadId: childThreadId })) return null;

        const currentLineage = await resolveThreadLineage(memoryStore, input.threadId);
        const currentSource = currentLineage.entries.at(-1)!;
        const currentFork = currentLineage.messages.find(message => message.id === input.branchPointMessageId);
        if (!currentFork) {
          throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
        }
        if (
          !isDeepStrictEqual(
            lineageSnapshot,
            currentLineage.entries.map(entry => ({
              thread: entry.thread,
              branch: entry.branch ? serializeThreadBranchMetadata(entry.branch) : null,
            })),
          ) ||
          !isDeepStrictEqual(forkSnapshot, currentFork)
        ) {
          throw createThreadBranchError(
            'BRANCH_MUTATION_CONFLICT',
            'The source thread changed while the branch was being created.',
          );
        }

        const branchCreatedAt = new Date();
        const branch: InternalThreadBranchMetadata = {
          parentThreadId: input.threadId,
          branchPointMessageId: currentFork.id,
          branchPointCreatedAt: new Date(currentFork.createdAt),
          branchCreatedAt,
          observationalMemoryThreadId: childThreadId,
          state: 'pending',
        };
        const config = this.getMergedThreadConfig();
        const observationalMemoryConfig = normalizeObservationalMemoryConfig(config.observationalMemory);
        if (observationalMemoryConfig && !memoryStore.supportsObservationalMemory) {
          throw createThreadBranchError(
            'BRANCHING_UNSUPPORTED',
            'Thread branching with Observational Memory requires adapter Observational Memory support.',
          );
        }
        let workingMemory: string | null = null;
        if (config.workingMemory?.enabled && (config.workingMemory.scope ?? 'resource') === 'thread') {
          workingMemory = await this.getWorkingMemory({
            threadId: input.threadId,
            resourceId: currentSource.thread.resourceId,
          });
        }
        const child: StorageThreadType = {
          id: childThreadId,
          resourceId: currentSource.thread.resourceId,
          title: input.title ?? currentSource.thread.title,
          metadata: {
            ...input.metadata,
            ...(workingMemory ? { workingMemory } : {}),
            ...threadBranchMetadataFields(branch),
          },
          createdAt: branchCreatedAt,
          updatedAt: branchCreatedAt,
        };

        let childCreated = false;
        try {
          await memoryStore.saveThread({ thread: child });
          childCreated = true;

          if (observationalMemoryConfig) {
            await this.cloneBranchObservationalMemory({
              memoryStore,
              sourceLineage: currentLineage,
              branchPoint: currentFork,
              childThreadId,
              resourceId: currentSource.thread.resourceId,
              scope: observationalMemoryConfig.scope ?? 'thread',
            });
          }

          const finalLineage = await resolveThreadLineage(memoryStore, input.threadId);
          const finalFork = finalLineage.messages.find(message => message.id === input.branchPointMessageId);
          const pendingChild = await memoryStore.getThreadById({ threadId: childThreadId });
          if (
            !finalFork ||
            !isDeepStrictEqual(
              lineageSnapshot,
              finalLineage.entries.map(entry => ({
                thread: entry.thread,
                branch: entry.branch ? serializeThreadBranchMetadata(entry.branch) : null,
              })),
            ) ||
            !isDeepStrictEqual(forkSnapshot, finalFork) ||
            !isDeepStrictEqual(child, pendingChild)
          ) {
            throw createThreadBranchError(
              'BRANCH_MUTATION_CONFLICT',
              'The source thread changed while the branch was being created.',
            );
          }

          branch.state = 'ready';
          const readyThread = await memoryStore.patchThread({
            id: childThreadId,
            metadata: {
              ...child.metadata,
              ...threadBranchMetadataFields(branch),
            },
          });
          return { thread: sanitizeThread(readyThread), branch: toPublicThreadBranchMetadata(branch) };
        } catch (error) {
          if (childCreated) {
            if (observationalMemoryConfig && memoryStore.supportsObservationalMemory) {
              try {
                await memoryStore.clearObservationalMemory(childThreadId, currentSource.thread.resourceId);
              } catch (rollbackError) {
                this.logger.error('Failed to rollback pending thread branch Observational Memory', rollbackError);
              }
            }
            try {
              await memoryStore.deleteThread({ threadId: childThreadId });
            } catch (rollbackError) {
              this.logger.error('Failed to rollback pending thread branch', rollbackError);
            }
          }
          throw error;
        }
      });
      if (result) return result;
    }

    throw createThreadBranchError(
      'BRANCH_MUTATION_CONFLICT',
      `Unable to allocate a unique branch thread ID after ${Memory.BRANCH_ID_COLLISION_RETRIES} attempts.`,
    );
  }

  private async cloneBranchObservationalMemory({
    memoryStore,
    sourceLineage,
    branchPoint,
    childThreadId,
    resourceId,
    scope,
  }: {
    memoryStore: MemoryStorage;
    sourceLineage: Awaited<ReturnType<typeof resolveThreadLineage>>;
    branchPoint: MastraDBMessage;
    childThreadId: string;
    resourceId: string;
    scope: 'thread' | 'resource';
  }): Promise<void> {
    const source = sourceLineage.entries.at(-1)!;
    const sourceStorageThreadId =
      scope === 'thread' ? source.thread.id : (source.branch?.observationalMemoryThreadId ?? null);
    const sourceRecord = await memoryStore.getObservationalMemory(sourceStorageThreadId, resourceId);
    if (!sourceRecord) return;

    const reachableMessageIds = Object.fromEntries(
      sourceLineage.messages
        .filter(message => compareMessageTuples(message, branchPoint) <= 0)
        .map(message => [message.id, message.id]),
    );
    const hasher = scope === 'resource' ? await this.hasher : undefined;
    let cloned = remapObservationalMemoryRecord(sourceRecord, {
      newThreadId: childThreadId,
      newResourceId: resourceId,
      messageIdMap: reachableMessageIds,
      sourceThreadId: scope === 'resource' ? source.thread.id : undefined,
      clonedThreadId: scope === 'resource' ? childThreadId : undefined,
      hasher,
    });
    if (cloned.lastObservedAt && cloned.lastObservedAt.getTime() > branchPoint.createdAt.getTime()) {
      cloned.lastObservedAt = new Date(branchPoint.createdAt);
      cloned.observedMessageIds = sourceLineage.messages
        .filter(message => message.createdAt.getTime() === branchPoint.createdAt.getTime())
        .filter(message => compareMessageTuples(message, branchPoint) <= 0)
        .map(message => message.id);
      cloned = withDurableObservationCursor(cloned);
    }
    const now = new Date();
    cloned.id = crypto.randomUUID();
    cloned.createdAt = now;
    cloned.updatedAt = now;
    await memoryStore.insertObservationalMemoryRecord(cloned);
  }

  public override async getParentThread(input: GetThreadBranchInput): Promise<StorageThreadType | null> {
    const memoryStore = await this.getMemoryStore();
    const entries = await validateThreadLineage(memoryStore, input.threadId);
    const selected = entries.at(-1)!;
    if (!selected.branch) return null;
    return sanitizeThread(entries.at(-2)!.thread);
  }

  public override async listBranches(input: ListThreadBranchesInput): Promise<ListThreadBranchesOutput> {
    const page = input.page ?? 0;
    const perPage = input.perPage ?? 100;
    if (
      !Number.isInteger(page) ||
      page < 0 ||
      (perPage === false ? page !== 0 : !Number.isInteger(perPage) || perPage <= 0)
    ) {
      throw createThreadBranchError('BRANCH_INVALID_REQUEST', 'Invalid branch pagination request.');
    }

    const memoryStore = await this.getMemoryStore();
    const parent = (await validateThreadLineage(memoryStore, input.threadId)).at(-1)!.thread;
    const toBranch = async (thread: StorageThreadType): Promise<BranchThreadOutput> => {
      await validateThreadLineage(memoryStore, thread.id);
      return {
        thread: sanitizeThread(thread),
        branch: toPublicThreadBranchMetadata(parseThreadBranchMetadata(thread)!),
      };
    };
    const { threads: selected, total } =
      perPage === false
        ? await listChildThreads(memoryStore, parent, 'ready').then(threads => ({ threads, total: threads.length }))
        : await listChildThreadsPage(memoryStore, parent, 'ready', page, perPage);
    const offset = perPage === false ? 0 : page * perPage;
    return {
      branches: await Promise.all(selected.map(toBranch)),
      total,
      page,
      perPage,
      hasMore: offset + selected.length < total,
    };
  }

  public override async getBranchHistory(input: GetThreadBranchInput): Promise<ThreadBranchHistoryOutput> {
    const memoryStore = await this.getMemoryStore();
    const entries = await validateThreadLineage(memoryStore, input.threadId);
    return {
      history: entries.map(entry => ({
        thread: sanitizeThread(entry.thread),
        branch: entry.branch ? toPublicThreadBranchMetadata(entry.branch) : null,
      })),
    };
  }

  async deleteThread(threadId: string): Promise<void> {
    const memoryStore = await this.getMemoryStore();
    await this.withBranchMutationLocks(
      await this.getBranchMutationThreadLockKeys(memoryStore, [threadId]),
      async () => {
        const thread = await memoryStore.getThreadById({ threadId });
        if (thread && parseThreadBranchMetadata(thread)?.state === 'pending') {
          throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
        }
        if (thread && (await hasChildThread(memoryStore, thread, 'ready'))) {
          throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'A thread with branches cannot be deleted.');
        }
        await this.deleteStoredThread(memoryStore, threadId, thread?.resourceId);
      },
    );
  }

  private async deleteStoredThread(memoryStore: MemoryStorage, threadId: string, resourceId?: string): Promise<void> {
    // Join in-flight observational-memory cycles for this thread first so their
    // vector writes land before `deleteThreadVectors` runs instead of after it —
    // a write that arrives after the cleanup is never removed and stays reachable
    // through resource-scoped recall. Only join an engine that already exists,
    // never instantiate one just to drain it (same rule as `settled()`).
    const engine = this._omEngine ? await this._omEngine : this._omEngineInstance;
    if (engine && resourceId) {
      await engine.waitForBuffering(threadId, resourceId, OM_DELETE_DRAIN_TIMEOUT_MS);
    }

    await memoryStore.deleteThread({ threadId });
    // Fire-and-forget (it never throws): neither deleteThread nor settled() may wait on
    // the pubsub, which can stall indefinitely while e.g. Redis reconnects.
    // The peer range still admits @mastra/core versions without clearThreadStream.
    if (typeof this.clearThreadStream === 'function') {
      void this.clearThreadStream(threadId, resourceId);
    }
    if (resourceId && memoryStore.supportsObservationalMemory) {
      await memoryStore.clearObservationalMemory(threadId, resourceId);
    }
    if (this.vector) {
      this.trackVectorCleanup(this.deleteThreadVectors(threadId));
    }
    await this.deleteThreadState(threadId);
  }

  /**
   * Thread state is its own domain, so the memory store's deleteThread cannot reach it. Agents
   * write it to the Mastra store, which can differ from this memory's store, so clear both.
   */
  private async deleteThreadState(threadId: string): Promise<void> {
    const stores = new Set(
      await Promise.all([
        this.storage.getStore('threadState'),
        this._mastraInstance?.getStorage()?.getStore('threadState'),
      ]),
    );
    await Promise.all(
      [...stores].map(store => {
        if (!store) return;
        // The peer range still admits @mastra/core versions without deleteAllStates.
        if (typeof store.deleteAllStates === 'function') return store.deleteAllStates({ threadId });
        return Promise.all(['task', 'goal'].map(type => store.deleteState({ threadId, type })));
      }),
    );
  }

  /**
   * Prefix shared by every message index. The index for the default embedding dimension is named
   * with the bare prefix; other dimensions add a dimension suffix, and a store that embeds the
   * text itself adds its own. Built here rather than read from `getEmbeddingIndexName()`, which
   * answers for one configuration and so would not match indexes written under another.
   */
  private get messageIndexPrefix(): string {
    const separator = this.vector?.indexSeparator ?? '_';
    return `memory${separator}messages`;
  }

  /**
   * Prefix shared by every observation index. Each observation index adds a dimension suffix.
   */
  private get observationIndexPrefix(): string {
    const separator = this.vector?.indexSeparator ?? '_';
    return `memory${separator}observations`;
  }

  /**
   * Lists the vector indexes whose name starts with one of the given prefixes.
   * Index names can carry a dimension suffix, so discovery matches on the prefix.
   */
  private async getMemoryVectorIndexes(prefixes: string[]): Promise<string[]> {
    if (!this.vector) return [];
    const indexes = await this.vector.listIndexes();
    return indexes.filter(name => prefixes.some(prefix => name.startsWith(prefix)));
  }

  /**
   * Deletes all vector embeddings associated with a thread.
   * This is called internally by deleteThread to clean up orphaned vectors.
   * Both message and observation vectors are removed, so no text of the deleted
   * thread stays reachable through resource-scoped retrieval.
   *
   * @param threadId - The ID of the thread whose vectors should be deleted
   */
  private async deleteThreadVectors(threadId: string): Promise<void> {
    try {
      const memoryIndexes = await this.getMemoryVectorIndexes([this.messageIndexPrefix, this.observationIndexPrefix]);

      await Promise.all(
        memoryIndexes.map(async (indexName: string) => {
          try {
            await this.vector!.deleteVectors({
              indexName,
              filter: { thread_id: threadId },
            });
          } catch {
            // The index keeps the vectors of the deleted thread, so report which one.
            this.logger.warn('Failed to delete vectors of the deleted thread from index', { threadId, indexName });
          }
        }),
      );
    } catch {
      this.logger.warn('Failed to clean up vectors of the deleted thread', { threadId });
    }
  }

  async updateWorkingMemory({
    threadId,
    resourceId,
    workingMemory,
    memoryConfig,
    observabilityContext,
  }: {
    threadId: string;
    resourceId?: string;
    workingMemory: string;
    memoryConfig?: MemoryConfigInternal;
    observabilityContext?: Partial<ObservabilityContext>;
  }): Promise<void> {
    const config = this.getMergedThreadConfig(memoryConfig || {});

    if (!config.workingMemory?.enabled) {
      throw new Error('Working memory is not enabled for this memory instance');
    }

    const span = this.createMemorySpan(
      'update',
      observabilityContext,
      { threadId, resourceId },
      {
        workingMemoryEnabled: true,
      },
    );

    try {
      const scope = config.workingMemory.scope || 'resource';

      // Guard: If resource-scoped working memory is enabled but no resourceId is provided, throw an error
      if (scope === 'resource' && !resourceId) {
        throw new Error(
          `Memory error: Resource-scoped working memory is enabled but no resourceId was provided. ` +
            `Either provide a resourceId or explicitly set workingMemory.scope to 'thread'.`,
        );
      }

      // Use mutex to prevent race conditions when multiple concurrent calls update the same resource/thread
      const mutexKey = scope === 'resource' ? `resource-${resourceId}` : `thread-${threadId}`;
      const mutex = this.updateWorkingMemoryMutexes.has(mutexKey)
        ? this.updateWorkingMemoryMutexes.get(mutexKey)!
        : new Mutex();
      this.updateWorkingMemoryMutexes.set(mutexKey, mutex);
      const release = await mutex.acquire();

      try {
        const memoryStore = await this.getMemoryStore();
        if (scope === 'resource' && resourceId) {
          await memoryStore.updateResource({
            resourceId,
            workingMemory,
          });
        } else {
          const thread = await memoryStore.getThreadById({ threadId });
          if (!thread || parseThreadBranchMetadata(thread)?.state === 'pending') {
            throw new Error(`Thread ${threadId} not found`);
          }

          await memoryStore.patchThread({
            id: threadId,
            metadata: {
              ...thread.metadata,
              workingMemory,
            },
          });
        }
      } finally {
        release();
      }

      span?.end({ output: { success: true } });
    } catch (error) {
      span?.error({ error: error as Error, endSpan: true });
      throw error;
    }
  }

  /**
   * Whether the configured storage can merge resource working memory atomically across processes.
   */
  override async supportsAtomicWorkingMemoryMerge(): Promise<boolean> {
    const memoryStore = await this.getMemoryStore();
    return memoryStore.supportsAtomicWorkingMemoryMerge === true;
  }

  /**
   * Deep-merges a partial JSON update into resource-scoped working memory as one
   * atomic storage operation, so concurrent writers (even in other processes) never
   * lose each other's fields. `null` values delete fields; arrays are replaced.
   * Requires schema-based working memory, resource scope, and a storage adapter
   * that supports atomic merges (e.g. PostgreSQL); otherwise throws.
   */
  override async mergeWorkingMemory({
    threadId,
    resourceId,
    workingMemory,
    memoryConfig,
    observabilityContext,
  }: {
    threadId: string;
    resourceId?: string;
    workingMemory: string | Record<string, unknown>;
    memoryConfig?: MemoryConfigInternal;
    observabilityContext?: Partial<ObservabilityContext>;
  }): Promise<void> {
    const config = this.getMergedThreadConfig(memoryConfig || {});

    if (!config.workingMemory?.enabled) {
      throw invalidMerge('Working memory is not enabled for this memory instance');
    }
    if (!config.workingMemory.schema) {
      throw invalidMerge('Working memory merge requires schema-based (JSON) working memory');
    }
    if ((config.workingMemory.scope || 'resource') !== 'resource' || !resourceId) {
      throw invalidMerge('Working memory merge requires resource-scoped working memory and a resourceId');
    }

    let patch: unknown = workingMemory;
    if (typeof workingMemory === 'string') {
      try {
        patch = JSON.parse(workingMemory);
      } catch {
        throw invalidMerge('Working memory merge requires a JSON object');
      }
    }
    if (!patch || typeof patch !== 'object' || Array.isArray(patch)) {
      throw invalidMerge('Working memory merge requires a JSON object');
    }

    const memoryStore = await this.getMemoryStore();
    if (!memoryStore.supportsAtomicWorkingMemoryMerge) {
      throw invalidMerge(
        `Atomic working memory merge is not supported by this storage adapter (${memoryStore.constructor.name}).`,
      );
    }

    const span = this.createMemorySpan(
      'update',
      observabilityContext,
      { threadId, resourceId },
      { workingMemoryEnabled: true },
    );

    try {
      await memoryStore.mergeResourceWorkingMemory({
        resourceId,
        merge: existing => {
          const parsed = parseWorkingMemoryJson(existing);
          const base = parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
          return JSON.stringify(deepMergeWorkingMemory(base, patch as Record<string, unknown>));
        },
      });
      span?.end({ output: { success: true } });
    } catch (error) {
      span?.error({ error: error as Error, endSpan: true });
      throw error;
    }
  }

  private updateWorkingMemoryMutexes = new Map<string, Mutex>();
  /**
   * @warning experimental! can be removed or changed at any time
   */
  async __experimental_updateWorkingMemoryVNext({
    threadId,
    resourceId,
    workingMemory,
    searchString,
    memoryConfig,
  }: {
    threadId: string;
    resourceId?: string;
    workingMemory: string;
    searchString?: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<{ success: boolean; reason: string }> {
    const config = this.getMergedThreadConfig(memoryConfig || {});
    this.assertWorkingMemoryStateSignalsCompatibility(config);

    if (!config.workingMemory?.enabled) {
      throw new Error('Working memory is not enabled for this memory instance');
    }

    // If the agent calls the update working memory tool multiple times simultaneously
    // each call could overwrite the other call
    // so get an in memory mutex to make sure this.getWorkingMemory() returns up to date data each time
    // Key off the merged config: scope defaults to 'resource', so threads sharing a
    // resource must share the lock even when the caller didn't pass a scope.
    const scope = config.workingMemory.scope || 'resource';
    const mutexKey = scope === 'resource' ? `resource-${resourceId}` : `thread-${threadId}`;
    const mutex = this.updateWorkingMemoryMutexes.has(mutexKey)
      ? this.updateWorkingMemoryMutexes.get(mutexKey)!
      : new Mutex();
    this.updateWorkingMemoryMutexes.set(mutexKey, mutex);
    const release = await mutex.acquire();

    try {
      const existingWorkingMemory = (await this.getWorkingMemory({ threadId, resourceId, memoryConfig })) || '';
      const template = await this.getWorkingMemoryTemplate({ memoryConfig });

      let reason = '';

      const templateContent = typeof template?.content === 'string' ? template.content : null;

      // Normalize content for comparison (handles whitespace variations)
      // This catches template duplicates even when LLM returns slightly different whitespace
      const normalizeForComparison = (str: string) => str.replace(/\s+/g, ' ').trim();
      const normalizedNewMemory = normalizeForComparison(workingMemory);
      const normalizedTemplate = templateContent ? normalizeForComparison(templateContent) : '';

      if (existingWorkingMemory) {
        if (searchString && existingWorkingMemory?.includes(searchString)) {
          workingMemory = existingWorkingMemory.replace(searchString, workingMemory);
          reason = `found and replaced searchString with newMemory`;
        } else if (
          existingWorkingMemory.includes(workingMemory) ||
          templateContent?.trim() === workingMemory.trim() ||
          // Also check normalized versions to catch template variations with different whitespace
          normalizedNewMemory === normalizedTemplate
        ) {
          return {
            success: false,
            reason: `attempted to insert duplicate data into working memory. this entry was skipped`,
          };
        } else {
          // Before appending, check if the new content is essentially the empty template
          // This prevents template duplication when the LLM sends the template again
          if (normalizedNewMemory === normalizedTemplate) {
            return {
              success: false,
              reason: `attempted to append empty template to working memory. this entry was skipped`,
            };
          }

          if (searchString) {
            reason = `attempted to replace working memory string that doesn't exist. Appending to working memory instead.`;
          } else {
            reason = `appended newMemory to end of working memory`;
          }

          workingMemory =
            existingWorkingMemory +
            `
${workingMemory}`;
        }
      } else if (workingMemory === templateContent || normalizedNewMemory === normalizedTemplate) {
        return {
          success: false,
          reason: `try again when you have data to add. newMemory was equal to the working memory template`,
        };
      } else {
        reason = `started new working memory`;
      }

      // Remove empty template insertions which models sometimes duplicate
      // Use both exact and normalized matching to catch variations
      if (templateContent) {
        workingMemory = workingMemory.replaceAll(templateContent, '');
        // Also try to remove template with normalized line endings
        const templateWithUnixLineEndings = templateContent.replace(/\r\n/g, '\n');
        const templateWithWindowsLineEndings = templateContent.replace(/\n/g, '\r\n');
        workingMemory = workingMemory.replaceAll(templateWithUnixLineEndings, '');
        workingMemory = workingMemory.replaceAll(templateWithWindowsLineEndings, '');
      }

      const scope = config.workingMemory.scope || 'resource';

      // Guard: If resource-scoped working memory is enabled but no resourceId is provided, throw an error
      if (scope === 'resource' && !resourceId) {
        throw new Error(
          `Memory error: Resource-scoped working memory is enabled but no resourceId was provided. ` +
            `Either provide a resourceId or explicitly set workingMemory.scope to 'thread'.`,
        );
      }

      const memoryStore = await this.getMemoryStore();
      if (scope === 'resource' && resourceId) {
        // Update working memory in resource table
        await memoryStore.updateResource({
          resourceId,
          workingMemory,
        });

        if (reason) {
          return { success: true, reason };
        }
      } else {
        // Update working memory in thread metadata (existing behavior)
        const thread = await memoryStore.getThreadById({ threadId });
        if (!thread || parseThreadBranchMetadata(thread)?.state === 'pending') {
          throw new Error(`Thread ${threadId} not found`);
        }

        await memoryStore.patchThread({
          id: threadId,
          metadata: {
            ...thread.metadata,
            workingMemory,
          },
        });
      }

      return { success: true, reason };
    } catch (e) {
      this.logger.error(e instanceof Error ? e.stack || e.message : JSON.stringify(e));
      return { success: false, reason: 'Tool error.' };
    } finally {
      release();
    }
  }

  /** Splits text into chunks of at most `tokenSize` English tokens, measured as characters. */
  protected chunkText(text: string, tokenSize = 4096) {
    return chunkMessageText(text, tokenSize * MESSAGE_EMBEDDING_CHARS_PER_TOKEN);
  }

  /** Splits text the way message saves do, so each chunk fits the embedder's input limit. */
  private chunkForEmbedder(text: string) {
    return chunkMessageText(
      text,
      resolveMaxChunkChars({ maxChunkChars: this.configuredMaxChunkChars, embedder: this.embedder }),
    );
  }

  private hasher = xxhash();

  // Embedding is computationally expensive, so cache content -> embeddings/chunks.
  // Bounded by an LRU so a long-running instance can't retain every embedded
  // message/query (and its vectors + chunk text) for the life of the process.
  private embeddingCache = new LRUCache<
    bigint,
    {
      chunks: string[];
      embeddings: Awaited<ReturnType<typeof embedMany>>['embeddings'];
      usage?: { tokens: number };
      dimension: number | undefined;
    }
  >({ max: DEFAULT_EMBEDDING_CACHE_MAX_SIZE });
  private firstEmbed: Promise<any> | undefined;
  protected async embedMessageContent(content: string, { observationChunks = false } = {}) {
    // Key by the content hash (not the content itself) to keep keys small. Use the
    // 64-bit hash: h32 is only 32 bits, so distinct contents collide after ~tens of
    // thousands of entries, which would return another message's cached embeddings.
    // Observation rows keep their original fixed-size chunks so replays overwrite the same rows.
    const key = (await this.hasher).h64(JSON.stringify([observationChunks, content]));
    const cached = this.embeddingCache.get(key);
    if (cached) {
      this.logger.debug('Embedding cache hit', { contentHash: key.toString(), chunks: cached.chunks.length });
      return cached;
    }
    const chunks = observationChunks ? this.chunkText(content) : this.chunkForEmbedder(content);
    const { embeddings, usage } = await this.embedValues(chunks);

    const result = {
      embeddings,
      chunks,
      usage,
      dimension: embeddings[0]?.length,
    };
    this.embeddingCache.set(key, result);
    return result;
  }

  // Message writes reuse the vectors of chunks they already embedded, so a repeated text (the same
  // reply in another thread, a re-saved message) isn't sent to the embedder again. Keyed by the
  // exact chunks, so a different chunk size is a miss, and emptied when the embedder or its options
  // change. Holds only vectors: each message still gets its own row id and metadata.
  private chunkEmbeddingCache = new LRUCache<bigint, Promise<number[][]>>({ max: DEFAULT_EMBEDDING_CACHE_MAX_SIZE });
  private chunkEmbeddingCacheOwner: Pick<MastraMemory, 'embedder' | 'embedderOptions'> = {};

  /**
   * Embeds one message's chunks, reusing vectors already produced for the same chunks. Usage is
   * returned only for a call that reached the embedder.
   */
  private async embedMessageChunks(chunks: string[]) {
    // The embedder and options that produce these vectors, read once: embedValues can wait (for
    // fastembed's first download) while setEmbedder swaps them, and the vectors must be cached
    // under the embedder that made them.
    const producer = { embedder: this.embedder, embedderOptions: this.embedderOptions };
    const key = (await this.hasher).h64(JSON.stringify(chunks));
    if (producer.embedder !== this.embedder || producer.embedderOptions !== this.embedderOptions) {
      return this.embedValues(chunks, producer);
    }
    const owner = this.chunkEmbeddingCacheOwner;
    if (owner.embedder !== producer.embedder || owner.embedderOptions !== producer.embedderOptions) {
      this.chunkEmbeddingCache.clear();
      this.chunkEmbeddingCacheOwner = producer;
    }
    const cached = this.chunkEmbeddingCache.get(key);
    if (cached) return { embeddings: await cached };

    const result = this.embedValues(chunks, producer);
    // Concurrent writers of the same chunks share this call. A failed call, or one without exactly
    // one embedding per chunk, is not kept, so the next write asks the embedder again.
    const embeddings = result.then(({ embeddings }) => {
      if (embeddings.length !== chunks.length) evict();
      return embeddings;
    });
    const evict = () => {
      if (this.chunkEmbeddingCache.get(key) === embeddings) this.chunkEmbeddingCache.delete(key);
    };
    embeddings.catch(evict);
    this.chunkEmbeddingCache.set(key, embeddings);
    return result;
  }

  /** Sends texts to the embedder through the AI SDK version that matches its spec. */
  private async embedValues(
    values: string[],
    { embedder, embedderOptions }: Pick<MastraMemory, 'embedder' | 'embedderOptions'> = this,
  ) {
    if (typeof embedder === `undefined`) {
      throw new Error(`Tried to embed message content but this Memory instance doesn't have an attached embedder.`);
    }
    // for fastembed multiple initial calls to embed will fail if the model hasn't been downloaded yet.
    const isFastEmbed = embedder.provider === `fastembed`;
    if (isFastEmbed && this.firstEmbed instanceof Promise) {
      // so wait for the first one
      await this.firstEmbed;
    }

    const options = { values, maxRetries: 3 };
    // Options share a public union; select the SDK-specific options alongside the model version.
    const model = embedder;
    let promise;
    switch (model.specificationVersion) {
      case 'v4':
        promise = embedManyV7({
          ...options,
          ...(embedderOptions as Omit<Parameters<typeof embedManyV7>[0], 'model' | 'values'>),
          model,
        });
        break;
      case 'v3':
        promise = embedManyV6({
          ...options,
          ...(embedderOptions as Omit<Parameters<typeof embedManyV6>[0], 'model' | 'values'>),
          model,
        });
        break;
      case 'v2':
        promise = embedManyV5({
          ...options,
          ...(embedderOptions as Omit<Parameters<typeof embedManyV5>[0], 'model' | 'values'>),
          model,
        });
        break;
      default:
        promise = embedMany({
          ...options,
          ...(embedderOptions as Omit<Parameters<typeof embedMany>[0], 'model' | 'values'>),
          model,
        });
        break;
    }

    if (isFastEmbed && !this.firstEmbed) this.firstEmbed = promise;
    const { embeddings, usage } = await promise;
    return { embeddings, usage };
  }

  /**
   * Metadata of each thread, spread onto that thread's vector rows so `semanticRecall.filter`
   * can match thread attributes.
   */
  private async loadThreadMetadata(threadIds: string[]): Promise<Map<string, Record<string, unknown>>> {
    const memoryStore = await this.getMemoryStore();
    const metadataByThread = new Map<string, Record<string, unknown>>();
    await Promise.all(
      threadIds.map(async threadId => {
        try {
          const thread = await memoryStore.getThreadById({ threadId });
          if (thread?.metadata) metadataByThread.set(threadId, thread.metadata);
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          throw new Error(
            `Could not fetch metadata for thread ${threadId} while writing semantic recall embeddings: ${message}`,
          );
        }
      }),
    );
    return metadataByThread;
  }

  /**
   * Embeds messages into vector rows in the shared format, without writing them. Every
   * message-vector write in this class builds its rows here.
   */
  private async buildMessageVectorRows({
    items,
    embeddedMessages,
  }: {
    items: MessageEmbeddingItem[];
    embeddedMessages?: Map<string, string>;
  }): Promise<MessageEmbeddingRows> {
    if (items.length === 0) return { ids: [], metadata: [], embeddedEntries: [] };
    if (!this.embedder && !this.isSelfEmbedding) {
      throw new Error(`Tried to embed message content but this Memory instance doesn't have an attached embedder.`);
    }

    return buildMessageEmbeddingRows({
      items,
      embed: this.isSelfEmbedding ? undefined : chunks => this.embedMessageChunks(chunks),
      maxChunkChars: resolveMaxChunkChars({ maxChunkChars: this.configuredMaxChunkChars, embedder: this.embedder }),
      loadThreadMetadata: threadIds => this.loadThreadMetadata(threadIds),
      embeddedMessages,
      // The run's record is kept per index; only agent runs pass one, and by then the dimension
      // probe behind the index name already ran when the processors were created.
      indexName: embeddedMessages
        ? this.getEmbeddingIndexName(this.isSelfEmbedding ? undefined : await this.getEmbeddingDimension())
        : undefined,
    });
  }

  /** Writes rows from {@link buildMessageVectorRows} into the message index for `config`. */
  private async writeMessageVectorRows({
    rows,
    config,
    embeddedMessages,
  }: {
    rows: MessageEmbeddingRows;
    config?: MemoryConfigInternal;
    embeddedMessages?: Map<string, string>;
  }): Promise<void> {
    if (!this.vector || rows.ids.length === 0) return;
    const { indexName } = await this.createEmbeddingIndex(rows.dimension, config);
    await upsertMessageVectors(this.vector, indexName, rows, embeddedMessages);
  }

  /**
   * Embeds messages and writes their vector rows.
   *
   * @returns Tokens billed by the embedder, if any.
   */
  private async writeMessageVectors(args: {
    items: MessageEmbeddingItem[];
    config?: MemoryConfigInternal;
    embeddedMessages?: Map<string, string>;
  }): Promise<{ tokens: number } | undefined> {
    if (!this.vector) return undefined;
    const rows = await this.buildMessageVectorRows(args);
    await this.writeMessageVectorRows({ ...args, rows });
    return rows.usage;
  }

  async saveMessages({
    messages,
    memoryConfig,
    observabilityContext,
    embeddedMessages,
  }: {
    messages: MastraDBMessage[];
    memoryConfig?: MemoryConfig | undefined;
    observabilityContext?: Partial<ObservabilityContext>;
    /** @internal See `MastraMemory.saveMessages`. */
    embeddedMessages?: Map<string, string>;
  }): Promise<{ messages: MastraDBMessage[]; usage?: { tokens: number } }> {
    return this.saveMessagesInternal({ messages, memoryConfig, observabilityContext, embeddedMessages }, []);
  }

  protected override __mastraPersistGeneratedMessages(
    input: GeneratedMessagePersistenceInput,
    generatedMessageIds: readonly string[],
  ): Promise<{ messages: MastraDBMessage[]; usage?: { tokens: number } }> {
    return this.saveMessagesInternal(input, generatedMessageIds);
  }

  private async saveMessagesInternal(
    {
      messages,
      memoryConfig,
      observabilityContext,
      embeddedMessages,
      thread,
      requireThreadCreation,
      skipVectors,
      generatedTimestampSource,
    }: GeneratedMessagePersistenceInput,
    generatedMessageIds: readonly string[],
  ): Promise<{ messages: MastraDBMessage[]; usage?: { tokens: number } }> {
    const span = this.createMemorySpan('save', observabilityContext, undefined, {
      messageCount: messages.length,
    });
    const phasesMs = { mutationChecks: 0, write: 0, validate: 0, vectors: 0 };

    try {
      // System messages are runtime instructions and should never be stored in memory.
      // Transient signals (`transient: true`) are delivery-only and must never be stored.
      // Then strip working memory tags from all persistable messages.
      const updatedMessages = this.prepareMessagesForPersistence(messages);

      const config = this.getMergedThreadConfig(memoryConfig);

      // Convert messages to MastraDBMessage format if needed
      const dbMessages = new MessageList({
        generateMessageId: () => this.generateId(),
      })
        .add(updatedMessages, 'memory')
        .get.all.db();
      if (generatedMessageIds.length > 0) {
        const inputOrder = new Map(messages.map((message, index) => [message.id, index]));
        dbMessages.sort(
          (a, b) =>
            (inputOrder.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (inputOrder.get(b.id) ?? Number.MAX_SAFE_INTEGER),
        );
      }

      const memoryStore = await this.getMemoryStore();
      const result = await this.writeValidatedMessages(
        memoryStore,
        dbMessages,
        { ids: generatedMessageIds, timestampSource: generatedTimestampSource },
        phasesMs,
        thread,
        requireThreadCreation,
      );
      const persistedMessages = result.messages;

      const vectorsStartedAt = Date.now();
      let usage: { tokens: number } | undefined;
      try {
        usage =
          this.vector && config.semanticRecall && !skipVectors
            ? await this.writeMessageVectors({
                items: persistedMessages.map(message => ({ message })),
                config,
                embeddedMessages,
              })
            : undefined;
      } finally {
        phasesMs.vectors = Date.now() - vectorsStartedAt;
      }

      const saveResult = { ...result, usage };

      endMemorySpan(span, {
        output: { success: true },
        attributes: {
          messageCount: dbMessages.length,
          embeddingTokens: saveResult.usage?.tokens,
          semanticRecallEnabled: Boolean(config.semanticRecall),
        },
        metadata: { phasesMs },
      });

      return saveResult;
    } catch (error) {
      failMemorySpan(span, error, { phasesMs });
      throw error;
    }
  }

  /**
   * Writes messages through the mutation guard and times its parts for the `memory: save` span.
   * `mutationChecks` is what the guard reads before the write (stored copies, owner threads and branch
   * lookups) plus the wait for its lock.
   */
  private writeValidatedMessages(
    memoryStore: MemoryStorage,
    messages: MastraDBMessage[],
    generated: GeneratedMessages,
    phasesMs: { mutationChecks: number; write: number; validate: number },
    thread?: StorageThreadType,
    requireThreadCreation?: boolean,
  ) {
    // Each part's time is recorded also when it rejects, so a slow save that fails still shows where it waited.
    const mutationStartedAt = Date.now();
    let writeStartedAt: number | undefined;
    return this.withValidatedMessageMutation(
      memoryStore,
      messages,
      async (acceptedMessages, existingById) => {
        // A message saved again keeps its first date. Most stores ignore a new one but return it, and
        // the message's vector would get it.
        const validatedMessages = acceptedMessages.map(message => {
          const stored = existingById.get(message.id);
          if (!stored || isOwnQueuedSignalRow(stored, message.threadId!)) return message;
          return { ...message, createdAt: new Date(stored.createdAt) };
        });
        const startedWrite = Date.now();
        writeStartedAt = startedWrite;
        phasesMs.mutationChecks = startedWrite - mutationStartedAt;
        let validateStartedAt: number | undefined;
        try {
          const reconciled = validatedMessages.map(message =>
            keepFinishedBackgroundResults(message, existingById.get(message.id)),
          );
          const storageResult = await memoryStore.saveMessages({ messages: reconciled });
          validateStartedAt = Date.now();
          phasesMs.write = validateStartedAt - startedWrite;
          await this.validateCanonicalPersistedMessages(memoryStore, reconciled, existingById, storageResult.messages);
          return storageResult;
        } finally {
          if (validateStartedAt === undefined) phasesMs.write = Date.now() - startedWrite;
          else phasesMs.validate = Date.now() - validateStartedAt;
        }
      },
      generated,
      thread,
      requireThreadCreation,
    ).finally(() => {
      // The guard failed before the write: its time belongs to the checks.
      if (writeStartedAt === undefined) phasesMs.mutationChecks = Date.now() - mutationStartedAt;
    });
  }

  private prepareMessagesForPersistence(messages: MastraDBMessage[]): MastraDBMessage[] {
    return messages
      .filter(m => m.role !== 'system' && !isTransientSignalMessage(m))
      .map(m => this.updateMessageToHideWorkingMemoryV2(m))
      .filter((m): m is MastraDBMessage => m !== null);
  }

  protected updateMessageToHideWorkingMemoryV2(message: MastraDBMessage): MastraDBMessage | null {
    const newMessage = { ...message };
    // Only spread content if it's a proper V2 object to avoid corrupting non-object content
    if (message.content && typeof message.content === 'object' && !Array.isArray(message.content)) {
      newMessage.content = { ...message.content };
    }

    // Trim only what removing the tags left behind. Text without working-memory tags is
    // saved as the model saw it, so the next run replays the same prompt (and keeps the
    // provider's prompt cache), matching core's filterMessagesForPersistence.
    const hideTags = (text: string) => {
      const cleaned = removeWorkingMemoryTags(text);
      return cleaned === text ? text : cleaned.trim();
    };

    if (typeof newMessage.content?.content === 'string' && newMessage.content.content.length > 0) {
      newMessage.content.content = hideTags(newMessage.content.content);
    }

    if (Array.isArray(newMessage.content?.parts)) {
      if (Array.isArray(newMessage.content.toolInvocations)) {
        newMessage.content.toolInvocations = removeWorkingMemoryToolInvocations(newMessage.content.toolInvocations);
      }
      const lastOriginalPart = newMessage.content.parts.at(-1);
      const sealMetadata = lastOriginalPart && 'metadata' in lastOriginalPart ? lastOriginalPart.metadata : undefined;
      newMessage.content.parts = removeWorkingMemoryToolInvocationParts(newMessage.content.parts).map(part => {
        if (part?.type === 'text') {
          const text = typeof part.text === 'string' ? part.text : '';
          return {
            ...part,
            text: hideTags(text),
          };
        }
        return part;
      });

      // The last part can be a hidden tool call. Retain its seal boundary on the
      // last surviving part without changing the live message used by the observer.
      const lastIndex = newMessage.content.parts.length - 1;
      const lastPart = newMessage.content.parts[lastIndex];
      if (lastPart && sealMetadata && typeof sealMetadata === 'object' && 'mastra' in sealMetadata) {
        const mastra = sealMetadata.mastra;
        if (mastra && typeof mastra === 'object' && 'sealedAt' in mastra && typeof mastra.sealedAt === 'number') {
          const existingMetadata = 'metadata' in lastPart ? lastPart.metadata : undefined;
          const metadata = existingMetadata && typeof existingMetadata === 'object' ? existingMetadata : {};
          const existingMastra =
            'mastra' in metadata && metadata.mastra && typeof metadata.mastra === 'object' ? metadata.mastra : {};
          newMessage.content.parts[lastIndex] = {
            ...lastPart,
            ...{ metadata: { ...metadata, mastra: { ...existingMastra, sealedAt: mastra.sealedAt } } },
          };
        }
      }

      // If all parts were filtered out (e.g., only contained updateWorkingMemory tool calls),
      // only skip the message when it also has no text content left.
      if (newMessage.content.parts.length === 0) {
        const hasContentText =
          typeof newMessage.content.content === 'string' && newMessage.content.content.trim().length > 0;

        if (!hasContentText) {
          return null;
        }
      }
    }

    return newMessage;
  }

  protected parseWorkingMemory(text: string): string | null {
    if (!this.threadConfig.workingMemory?.enabled) return null;

    const content = extractWorkingMemoryContent(text);
    return content?.trim() ?? null;
  }

  public async getWorkingMemory({
    threadId,
    resourceId,
    memoryConfig,
    runState,
  }: {
    threadId: string;
    resourceId?: string;
    memoryConfig?: MemoryConfigInternal;
    runState?: MemoryRunState;
  }): Promise<string | null> {
    const config = this.getMergedThreadConfig(memoryConfig || {});
    if (!config.workingMemory?.enabled) {
      return null;
    }

    const scope = config.workingMemory.scope || 'resource';
    let workingMemoryData: string | null = null;

    // Guard: If resource-scoped working memory is enabled but no resourceId is provided, throw an error
    if (scope === 'resource' && !resourceId) {
      throw new Error(
        `Memory error: Resource-scoped working memory is enabled but no resourceId was provided. ` +
          `Either provide a resourceId or explicitly set workingMemory.scope to 'thread'.`,
      );
    }

    if (scope === 'resource' && resourceId) {
      const loadWorkingMemory = async () => {
        const memoryStore = await this.getMemoryStore();
        const resource = await memoryStore.getResourceById({ resourceId });
        return typeof resource?.workingMemory === 'string' && resource.workingMemory ? resource.workingMemory : null;
      };
      workingMemoryData = runState
        ? await runState.load(`working-memory:resource:${resourceId}`, loadWorkingMemory)
        : await loadWorkingMemory();
    } else {
      const thread = runState?.threadLoaded ? runState.thread : await this.getThreadById({ threadId });
      const stored = thread?.metadata?.workingMemory;
      workingMemoryData = typeof stored === 'string' && stored ? stored : null;
    }

    if (!workingMemoryData) {
      return null;
    }

    return workingMemoryData;
  }

  /**
   * Gets the working memory template for the current memory configuration.
   * Supports both ZodObject and JSONSchema7 schemas.
   *
   * @param memoryConfig - The memory configuration containing the working memory settings
   * @returns The working memory template with format and content, or null if working memory is disabled
   */
  public async getWorkingMemoryTemplate({
    memoryConfig,
  }: {
    memoryConfig?: MemoryConfigInternal;
  }): Promise<WorkingMemoryTemplate | null> {
    const config = this.getMergedThreadConfig(memoryConfig);

    if (!config.workingMemory?.enabled) {
      return null;
    }

    // Get thread from storage
    if (config.workingMemory?.schema) {
      try {
        const schema = config.workingMemory.schema;
        let convertedSchema: JSONSchema7;

        // Convert any PublicSchema to StandardSchemaWithJSON, then extract JSON Schema
        if (isStandardSchemaWithJSON(schema)) {
          convertedSchema = schema['~standard'].jsonSchema.output({ target: 'draft-07' }) as JSONSchema7;
        } else {
          // Convert to standard schema first, then get JSON Schema
          const standardSchema = toStandardSchema(schema);
          convertedSchema = standardSchema['~standard'].jsonSchema.output({ target: 'draft-07' }) as JSONSchema7;
        }

        return { format: 'json', content: JSON.stringify(convertedSchema) };
      } catch (error) {
        this.logger.error('Error converting schema', error);
        throw error;
      }
    }

    // Return working memory from metadata
    const memory = config.workingMemory.template || this.defaultWorkingMemoryTemplate;
    return { format: 'markdown', content: memory.trim() };
  }

  public async getSystemMessage({
    threadId,
    resourceId,
    memoryConfig,
    runState,
  }: {
    threadId: string;
    resourceId?: string;
    memoryConfig?: MemoryConfigInternal;
    runState?: MemoryRunState;
  }): Promise<string | null> {
    const config = this.getMergedThreadConfig(memoryConfig);
    this.assertWorkingMemoryStateSignalsCompatibility(config);
    if (!config.workingMemory?.enabled) {
      return null;
    }

    // When working memory is opted into the state-signals delivery path, suppress
    // the system-message rendering. The WorkingMemoryStateProcessor delivers the
    // template + data as a state signal instead.
    if (config.workingMemory?.useStateSignals) {
      return null;
    }

    const loadTemplate = () => this.getWorkingMemoryTemplate({ memoryConfig });
    const workingMemoryTemplate = runState
      ? await runState.load('working-memory:template', loadTemplate)
      : await loadTemplate();
    const workingMemoryData = await this.getWorkingMemory({
      threadId,
      resourceId,
      memoryConfig: config,
      runState,
    });

    if (!workingMemoryTemplate) {
      return null;
    }

    const workingMemoryConfig = config.workingMemory;

    // In readOnly or non-agent-managed mode, provide context without tool instructions.
    // With agentManaged: false the app still updates the memory, so the agent must not claim it can't.
    // Render through getWorkingMemoryInstruction, the same method agents use, so both paths agree.
    // `undefined` keeps the built-in text (the agent's processor falls back the same way), and an
    // override that returns an empty string sends no instruction, so report that as null.
    const args: WorkingMemoryInstructionArgs =
      config?.readOnly || workingMemoryConfig.agentManaged === false
        ? {
            kind: 'read-only',
            template: workingMemoryTemplate,
            data: workingMemoryData,
            autoUpdated: !config?.readOnly,
          }
        : {
            // Same check the agent's WorkingMemory processor uses (see MastraMemory.getInputProcessors).
            kind: 'version' in workingMemoryConfig && workingMemoryConfig.version === 'vnext' ? 'vnext' : 'tool',
            template: workingMemoryTemplate,
            data: workingMemoryData,
          };
    const instruction = this.getWorkingMemoryInstruction(args) ?? this.renderBuiltInWorkingMemoryInstruction(args);
    return instruction || null;
  }

  /** Fetch current stored copies of messages in a resumed turn, bypassing run-state history caches. */
  public async getPersistedMessages(threadId: string, ids: string[]): Promise<MastraDBMessage[]> {
    if (!ids.length) return [];
    const memoryStore = await this.getMemoryStore();
    const result = await memoryStore.listMessages({
      threadId,
      perPage: 0,
      include: ids.map(id => ({ id })),
      includeTotal: false,
    });
    return result.messages.filter(message => ids.includes(message.id));
  }

  /**
   * Get everything needed for an LLM call in one shot.
   *
   * Assembles the system message (observations + working memory), loads
   * unobserved messages from storage, and returns them ready to use.
   *
   * @example
   * ```ts
   * const ctx = await memory.getContext({ threadId });
   * const result = await generateText({
   *   model: openai('gpt-4o'),
   *   system: ctx.systemMessage,
   *   messages: ctx.messages.map(toAiSdkMessage),
   * });
   * ```
   */
  public async getContext(opts: {
    threadId: string;
    resourceId?: string;
    memoryConfig?: MemoryConfigInternal;
    runState?: MemoryRunState;
  }): Promise<{
    /** Fully-formed system message (observations + instructions + working memory), or undefined if none. */
    systemMessage: string | undefined;
    /** Messages for the LLM — unobserved messages if OM is active, or recent messages from history. */
    messages: MastraDBMessage[];
    /** Whether observations exist for this thread. */
    hasObservations: boolean;
    /** The OM record, if OM is active. */
    omRecord: ObservationalMemoryRecord | null;
    /** The om-continuation reminder message, if OM has observations. Caller decides where to place it. */
    continuationMessage: MastraDBMessage | undefined;
    /** Formatted context blocks from other threads (resource scope only). */
    otherThreadsContext: string | undefined;
  }> {
    const { threadId, resourceId, memoryConfig, runState } = opts;
    const config = this.getMergedThreadConfig(memoryConfig);
    const memoryStore = await this.getMemoryStore();

    // Build system message parts
    const systemParts: string[] = [];

    // 1. OM observations system message
    let hasObservations = false;
    let omRecord: ObservationalMemoryRecord | null = null;
    let continuationMessage: MastraDBMessage | undefined;
    let otherThreadsContext: string | undefined;

    const omEngine = await this.omEngine;
    if (omEngine) {
      const loadOmRecord = () => omEngine.getRecord(threadId, resourceId);
      omRecord = runState
        ? await runState.load(`observational-memory:record:${threadId}:${resourceId ?? ''}`, loadOmRecord)
        : await loadOmRecord();
      if (omRecord?.activeObservations) {
        hasObservations = true;

        // For resource scope, load other threads' unobserved context
        if (omEngine.scope === 'resource' && resourceId) {
          const loadOtherThreadsContext = () => omEngine.getOtherThreadsContext(resourceId, threadId);
          otherThreadsContext = runState
            ? await runState.load(
                `observational-memory:other-threads:${resourceId}:${threadId}:${omRecord.lastObservedAt ?? ''}`,
                loadOtherThreadsContext,
              )
            : await loadOtherThreadsContext();
        }

        const obsSystemMessage = await omEngine.buildContextSystemMessage({
          threadId,
          resourceId,
          record: omRecord,
          unobservedContextBlocks: otherThreadsContext,
        });
        if (obsSystemMessage) {
          systemParts.push(obsSystemMessage);
        }

        // Build the continuation reminder message
        const { OBSERVATION_CONTINUATION_HINT } = await import('./processors/observational-memory/constants');
        continuationMessage = {
          id: 'om-continuation',
          role: 'user' as const,
          createdAt: new Date(0),
          content: {
            format: 2 as const,
            parts: [
              {
                type: 'text' as const,
                text: `<system-reminder>${OBSERVATION_CONTINUATION_HINT}</system-reminder>`,
              },
            ],
          },
          threadId,
          resourceId,
        };
      }
    }

    // 2. Working memory system message
    const workingMemoryMessage = await this.getSystemMessage({
      threadId,
      resourceId,
      memoryConfig: config,
      runState,
    });
    if (workingMemoryMessage) {
      systemParts.push(workingMemoryMessage);
    }

    // 3. Load messages — unobserved if OM is active, or recent N
    let messages: MastraDBMessage[];
    if (omEngine && omRecord) {
      const boundary = omRecord.lastObservedAt ? new Date(omRecord.lastObservedAt).toISOString() : '';
      const record = omRecord;
      const loadMessages = () => omEngine.loadUnobservedMessages({ threadId, resourceId, record });
      const scopeKey =
        omEngine.scope === 'resource' && resourceId
          ? `resource:${resourceId}:thread:${threadId}`
          : `thread:${threadId}`;
      messages = runState
        ? await runState.load(`observational-memory:messages:${scopeKey}:${boundary}`, loadMessages)
        : await loadMessages();
    } else {
      // No OM: load recent messages
      const lastMessages = normalizeMessageHistoryConfig(config.lastMessages, config.messageHistory);
      if (!lastMessages.enabled) {
        messages = [];
      } else if (lastMessages.maxTokens !== undefined) {
        const storedBoundary = getMemoryTokenBoundary(await memoryStore.getThreadById({ threadId, resourceId }));
        const boundary =
          storedBoundary?.maxTokens === lastMessages.maxTokens &&
          storedBoundary.atMaxRemoveTokens === lastMessages.atMaxRemoveTokens
            ? storedBoundary
            : undefined;
        const tokenCounter = this.createMemoryTokenCounter()!;
        const loaded = await loadMessageHistory({
          storage: memoryStore,
          threadId,
          resourceId,
          boundary,
          maxMessages: lastMessages.maxMessages,
          maxTokens: lastMessages.maxTokens,
          tokenCounter,
          initialTokens: 24,
        });
        const messageList = new MessageList();
        messageList.add(loaded.messages, 'memory');
        if (systemParts.length) messageList.addSystem(systemParts.join('\n\n'));
        const limiter = new TokenLimiterProcessor({
          limit: lastMessages.maxTokens,
          atMaxRemoveTokens: lastMessages.atMaxRemoveTokens,
          trimMode: 'memory-only',
          tokenCounter,
        });
        await limiter.processInput({
          messageList,
          messages: messageList.get.all.db(),
          systemMessages: messageList.getAllSystemMessages(),
          state: {},
          durableState: {},
          retryCount: 0,
          abort: reason => {
            throw new Error(reason);
          },
        });
        messages = messageList.get.all.db();
      } else {
        const result = await queryThreadMessages(memoryStore, {
          threadId,
          resourceId,
          orderBy: { field: 'createdAt', direction: 'DESC' },
          perPage: lastMessages.maxMessages!,
          // Only `messages` is consumed here; skip the COUNT(*) work.
          includeTotal: false,
        });
        messages = result.messages.reverse();
      }
    }

    return {
      systemMessage: systemParts.length > 0 ? systemParts.join('\n\n') : undefined,
      messages,
      hasObservations,
      omRecord,
      continuationMessage,
      otherThreadsContext,
    };
  }

  /**
   * Raw message upsert — apply the persistence projection without embedding or extracting working memory.
   * Used by the processor to save sealed messages before firing a background buffer operation.
   */
  async persistMessages(
    messages: MastraDBMessage[],
    generatedMessageIds: readonly string[] = [],
    /** Parent of the save's `memory: save` span. */
    observabilityContext?: Partial<ObservabilityContext>,
  ): Promise<void> {
    if (messages.length === 0) return;

    const persistableMessages = this.prepareMessagesForPersistence(messages);
    if (persistableMessages.length === 0) return;

    const memoryStore = await this.getMemoryStore();
    const persistedIds = new Set(persistableMessages.map(message => message.id));
    const span = this.createMemorySpan('save', observabilityContext, undefined, {
      messageCount: persistableMessages.length,
    });
    const phasesMs = { mutationChecks: 0, write: 0, validate: 0 };
    try {
      await this.writeValidatedMessages(
        memoryStore,
        persistableMessages,
        // Sealed responses come from the live message list, before the normal step save.
        { ids: generatedMessageIds.filter(messageId => persistedIds.has(messageId)), timestampSource: 'message-list' },
        phasesMs,
      );
      endMemorySpan(span, { output: { success: true }, metadata: { phasesMs } });
    } catch (error) {
      failMemorySpan(span, error, { phasesMs });
      throw error;
    }
  }

  /**
   * One-time initialization of the shared ObservationalMemory engine.
   * Called lazily by the `omEngine` getter on first access.
   */
  private async _initOMEngine(): Promise<ObservationalMemory | null> {
    const omConfig = normalizeObservationalMemoryConfig(this.threadConfig.observationalMemory);
    if (!omConfig) return null;

    const memoryStore = await this.storage.getStore('memory');
    if (!memoryStore) return null;

    const coreSupportsOM = coreFeatures.has('observationalMemory');
    if (!coreSupportsOM) {
      throw new Error(
        'Observational memory is enabled but the installed version of @mastra/core does not support it. ' +
          'Please upgrade @mastra/core to a version that includes observational memory support.',
      );
    }

    if (omConfig.observation?.bufferTokens !== false && !coreFeatures.has('asyncBuffering')) {
      throw new Error(
        'Observational memory async buffering is enabled by default but the installed version of @mastra/core does not support it. ' +
          'Either upgrade @mastra/core, @mastra/memory, and your storage adapter (@mastra/libsql, @mastra/pg, @mastra/mongodb, or @mastra/convex) to the latest version, ' +
          'or explicitly disable async buffering by setting `observation: { bufferTokens: false }` in your observationalMemory config.',
      );
    }

    if (!coreFeatures.has('request-response-id-rotation')) {
      throw new Error(
        'Observational memory requires @mastra/core support for request-response-id-rotation. Please bump @mastra/core to a newer version.',
      );
    }

    const { ObservationalMemory: OMClass } = await import('./processors/observational-memory');

    const onIndexObservations = this.hasRetrievalSearch(omConfig.retrieval)
      ? async (observation: {
          text: string;
          groupId: string;
          range: string;
          threadId: string;
          resourceId: string;
          observedAt?: Date;
          recordId?: string;
        }) => {
          await this.indexObservation(observation);
        }
      : undefined;

    return new OMClass({
      storage: memoryStore,
      memory: this,
      liveDateHints: omConfig.liveDateHints,
      scope: omConfig.scope,
      retrieval: omConfig.retrieval,
      activateAfterIdle: omConfig.activateAfterIdle,
      activateOnProviderChange: omConfig.activateOnProviderChange,
      shareTokenBudget: omConfig.shareTokenBudget,
      model: omConfig.model,
      autoModels: omConfig.autoModels,
      canUseProvider: omConfig.canUseProvider,
      resolveModel: omConfig.resolveModel,
      mastra: this._mastraInstance,
      onIndexObservations,
      onDebugEvent: omConfig.onDebugEvent,
      hooks: omConfig.hooks,
      observation: omConfig.observation
        ? {
            model: omConfig.observation.model,
            messageTokens: omConfig.observation.messageTokens,
            modelSettings: omConfig.observation.modelSettings,
            maxTokensPerBatch: omConfig.observation.maxTokensPerBatch,
            providerOptions: omConfig.observation.providerOptions,
            bufferTokens: omConfig.observation.bufferTokens,
            bufferOnIdle: omConfig.observation.bufferOnIdle,
            observeOnContextOverflow: omConfig.observation.observeOnContextOverflow,
            bufferActivation: omConfig.observation.bufferActivation,
            blockAfter: omConfig.observation.blockAfter,
            previousObserverTokens: omConfig.observation.previousObserverTokens,
            instruction: omConfig.observation.instruction,
            inputProcessors: omConfig.observation.inputProcessors,
            threadTitle: omConfig.observation.threadTitle,
            observeAttachments: omConfig.observation.observeAttachments,
            tokenCounting: omConfig.observation.tokenCounting,
            observeReasoning: omConfig.observation.observeReasoning,
            continuationHints: omConfig.observation.continuationHints,
            maxRetries: omConfig.observation.maxRetries,
            failurePolicy: omConfig.observation.failurePolicy,
            extract: omConfig.observation.extract,
          }
        : undefined,
      reflection: omConfig.reflection
        ? {
            model: omConfig.reflection.model,
            maxRetries: omConfig.reflection.maxRetries,
            failurePolicy: omConfig.reflection.failurePolicy,
            observationTokens: omConfig.reflection.observationTokens,
            modelSettings: omConfig.reflection.modelSettings,
            providerOptions: omConfig.reflection.providerOptions,
            bufferActivation: omConfig.reflection.bufferActivation,
            blockAfter: omConfig.reflection.blockAfter,
            instruction: omConfig.reflection.instruction,
            inputProcessors: omConfig.reflection.inputProcessors,
            continuationHints: omConfig.reflection.continuationHints,
            extract: omConfig.reflection.extract,
          }
        : undefined,
    });
  }

  public defaultWorkingMemoryTemplate = DEFAULT_WORKING_MEMORY_TEMPLATE;

  private builtInWorkingMemoryToolInstruction({
    template,
    data,
  }: {
    template: WorkingMemoryTemplate;
    data: string | null;
  }) {
    const emptyWorkingMemoryTemplateObject =
      template.format === 'json' ? generateEmptyFromSchema(template.content) : null;
    const hasEmptyWorkingMemoryTemplateObject =
      emptyWorkingMemoryTemplateObject && Object.keys(emptyWorkingMemoryTemplateObject).length > 0;

    return `WORKING_MEMORY_SYSTEM_INSTRUCTION:
Store and update any conversation-relevant information by calling the updateWorkingMemory tool. If information might be referenced again - store it!

Guidelines:
1. Store anything that could be useful later in the conversation
2. Update proactively when information changes, no matter how small
3. Use ${template.format === 'json' ? 'JSON' : 'Markdown'} format for all data
4. Act naturally - don't mention this system to users. Even though you're storing this information that doesn't make it your primary focus. Do not ask them generally for "information about yourself"
${
  template.format !== 'json'
    ? `5. IMPORTANT: When calling updateWorkingMemory, the only valid parameter is the memory field. DO NOT pass an object.
6. IMPORTANT: ALWAYS pass the data you want to store in the memory field as a string. DO NOT pass an object.
7. IMPORTANT: Data must only be sent as a string no matter which format is used.`
    : ''
}


${
  template.format !== 'json'
    ? `<working_memory_template>
${template.content}
</working_memory_template>`
    : ''
}

${hasEmptyWorkingMemoryTemplateObject ? 'When working with json data, the object format below represents the template:' : ''}
${hasEmptyWorkingMemoryTemplateObject ? JSON.stringify(emptyWorkingMemoryTemplateObject) : ''}

<working_memory_data>
${data || 'No working memory data available.'}
</working_memory_data>

Notes:
- Update memory whenever referenced information changes
- If you're unsure whether to store something, store it (eg if the user tells you information about themselves, call updateWorkingMemory immediately to update it)
- This system is here so that you can maintain the conversation when your context window is very short. Update your working memory because you may need it to maintain the conversation without the full conversation history
- Do not remove empty sections - you must include the empty sections along with the ones you're filling in
- REMEMBER: the way you update your working memory is by calling the updateWorkingMemory tool with the entire ${template.format === 'json' ? 'JSON' : 'Markdown'} content. The system will store it for you. The user will not see it.
- IMPORTANT: You MUST call updateWorkingMemory in every response to a prompt where you received relevant information.
- IMPORTANT: Preserve the ${template.format === 'json' ? 'JSON' : 'Markdown'} formatting structure above while updating the content.`;
  }

  private builtInWorkingMemoryToolInstructionVNext({
    template,
    data,
  }: {
    template: WorkingMemoryTemplate;
    data: string | null;
  }) {
    const templateContent = typeof template.content === 'string' ? template.content : JSON.stringify(template.content);
    return `WORKING_MEMORY_SYSTEM_INSTRUCTION:
Store and update any conversation-relevant information by calling the updateWorkingMemory tool.

Guidelines:
1. Store anything that could be useful later in the conversation
2. Update proactively when information changes, no matter how small
3. Use ${template.format === 'json' ? 'JSON' : 'Markdown'} format for all data
4. Act naturally - don't mention this system to users. Even though you're storing this information that doesn't make it your primary focus. Do not ask them generally for "information about yourself"
5. If your memory has not changed, you do not need to call the updateWorkingMemory tool. By default it will persist and be available for you in future interactions
6. Information not being relevant to the current conversation is not a valid reason to replace or remove working memory information. Your working memory spans across multiple conversations and may be needed again later, even if it's not currently relevant.

<working_memory_template>
${templateContent}
</working_memory_template>

<working_memory_data>
${data || 'No working memory data available.'}
</working_memory_data>

Notes:
- Update memory whenever referenced information changes
${
  templateContent !== DEFAULT_WORKING_MEMORY_TEMPLATE
    ? `- Only store information if it's in the working memory template, do not store other information unless the user asks you to remember it, as that non-template information may be irrelevant`
    : `- If you're unsure whether to store something, store it (eg if the user tells you information about themselves, call updateWorkingMemory immediately to update it)
`
}
- This system is here so that you can maintain the conversation when your context window is very short. Update your working memory because you may need it to maintain the conversation without the full conversation history
- REMEMBER: the way you update your working memory is by calling the updateWorkingMemory tool with the ${template.format === 'json' ? 'JSON' : 'Markdown'} content. The system will store it for you. The user will not see it.
- IMPORTANT: You MUST call updateWorkingMemory in every response to a prompt where you received relevant information if that information is not already stored.
- IMPORTANT: Preserve the ${template.format === 'json' ? 'JSON' : 'Markdown'} formatting structure above while updating the content.
`;
  }

  private builtInReadOnlyWorkingMemoryInstruction({
    data,
    autoUpdated = false,
  }: {
    template: WorkingMemoryTemplate;
    data: string | null;
    autoUpdated?: boolean;
  }) {
    return `WORKING_MEMORY_SYSTEM_INSTRUCTION (${autoUpdated ? 'AUTO-UPDATED' : 'READ-ONLY'}):
The following is your working memory - persistent information about the user and conversation collected over previous interactions. This data is provided for context to help you maintain continuity.

<working_memory_data>
${data || 'No working memory data available.'}
</working_memory_data>

Guidelines:
1. Use this information to provide personalized and contextually relevant responses
2. Act naturally - don't mention this system to users. This information should inform your responses without being explicitly referenced
3. ${
      autoUpdated
        ? "This memory is updated automatically after each response. When the user shares or corrects information, acknowledge it naturally. Never say you can't save or update it"
        : 'This memory is read-only in the current session - you cannot update it'
    }

Notes:
- This system is here so that you can maintain the conversation when your context window is very short
- The user will not see the working memory data directly`;
  }

  /** Instruction for agents that update working memory with the updateWorkingMemory tool. Override to customize it. */
  protected getWorkingMemoryToolInstruction(args: { template: WorkingMemoryTemplate; data: string | null }): string {
    return this.builtInWorkingMemoryToolInstruction(args);
  }

  /** Instruction for `version: 'vnext'` template working memory. Override to customize it. */
  protected __experimental_getWorkingMemoryToolInstructionVNext(args: {
    template: WorkingMemoryTemplate;
    data: string | null;
  }): string {
    return this.builtInWorkingMemoryToolInstructionVNext(args);
  }

  /**
   * Generate read-only working memory instructions.
   * This provides the working memory context without any tool update instructions.
   * Used when memory is in readOnly mode, or with `autoUpdated` when the app updates it (agentManaged: false).
   * Override to customize it.
   */
  protected getReadOnlyWorkingMemoryInstruction(args: {
    template: WorkingMemoryTemplate;
    data: string | null;
    autoUpdated?: boolean;
  }): string {
    return this.builtInReadOnlyWorkingMemoryInstruction(args);
  }

  /**
   * Renders the working memory instruction an agent receives, using the instruction methods above,
   * so a subclass that overrides them changes what the model sees. Return `undefined` to use the
   * built-in instruction, or an empty string to send none.
   */
  override getWorkingMemoryInstruction(args: WorkingMemoryInstructionArgs): string | undefined {
    switch (args.kind) {
      case 'read-only':
        return this.getReadOnlyWorkingMemoryInstruction(args);
      case 'vnext':
        return this.__experimental_getWorkingMemoryToolInstructionVNext(args);
      case 'tool':
        return this.getWorkingMemoryToolInstruction(args);
    }
  }

  /**
   * The built-in text, ignoring subclass overrides of the instruction methods. Used when
   * getWorkingMemoryInstruction returns `undefined`, matching the agent processor's own fallback.
   */
  private renderBuiltInWorkingMemoryInstruction(args: WorkingMemoryInstructionArgs): string {
    switch (args.kind) {
      case 'read-only':
        return this.builtInReadOnlyWorkingMemoryInstruction(args);
      case 'vnext':
        return this.builtInWorkingMemoryToolInstructionVNext(args);
      case 'tool':
        return this.builtInWorkingMemoryToolInstruction(args);
    }
  }

  private isVNextWorkingMemoryConfig(config?: MemoryConfig): boolean {
    if (!config?.workingMemory) return false;

    const isMDWorkingMemory =
      !(`schema` in config.workingMemory) &&
      (typeof config.workingMemory.template === `string` || config.workingMemory.template) &&
      config.workingMemory;

    return Boolean(isMDWorkingMemory && isMDWorkingMemory.version === `vnext`);
  }

  private assertWorkingMemoryStateSignalsCompatibility(config?: MemoryConfigInternal): void {
    if (config?.workingMemory?.useStateSignals === true && this.isVNextWorkingMemoryConfig(config)) {
      throw new Error(
        "workingMemory.useStateSignals is not supported with workingMemory.version: 'vnext'. Use stable template working memory or disable useStateSignals.",
      );
    }
  }

  private getObservationEmbeddingIndexName(dimensions?: number): string {
    const separator = this.vector?.indexSeparator ?? '_';
    // A self-embedding store picks its own dimension, so this name is keyed on the mode.
    if (this.isSelfEmbedding) {
      return `${this.observationIndexPrefix}${separator}selfembed`;
    }
    const defaultDimensions = 384;
    const usedDimensions = dimensions ?? defaultDimensions;
    return `${this.observationIndexPrefix}${separator}${usedDimensions}`;
  }

  private async createObservationEmbeddingIndex(dimensions?: number): Promise<{ indexName: string }> {
    const defaultDimensions = 384;
    const usedDimensions = dimensions ?? defaultDimensions;
    const indexName = this.getObservationEmbeddingIndexName(dimensions);

    if (typeof this.vector === `undefined`) {
      throw new Error(
        `Tried to create observation embedding index but no vector db is attached to this Memory instance.`,
      );
    }

    await this.vector.createIndex({
      indexName,
      // A self-embedding store derives the dimension from its own model configuration.
      ...(this.isSelfEmbedding ? {} : { dimension: usedDimensions }),
      // Observation search filters by these fields. Semantic recall indexes the same ones.
      metadataIndexes: ['resource_id', 'thread_id'],
    } as any);

    return { indexName };
  }

  /**
   * Search observation groups across threads by semantic similarity.
   * Requires a vector store and embedder to be configured.
   */
  public async searchMessages({
    query,
    resourceId,
    topK = 10,
    filter,
  }: {
    query: string;
    resourceId: string;
    topK?: number;
    filter?: {
      threadId?: string;
      observedAfter?: Date;
      observedBefore?: Date;
    };
  }): Promise<{
    results: Array<{
      threadId: string;
      score: number;
      groupId?: string;
      recordId?: string;
      range?: string;
      text?: string;
      observedAt?: Date;
    }>;
  }> {
    if (!this.vector) {
      throw new Error('searchMessages requires a vector store. Configure vector and embedder on your Memory instance.');
    }

    // A self-embedding store takes the search string itself and embeds it with the model that
    // embedded the observations.
    const queries: Array<{ queryVector: number[] } | { queryText: string }> = [];
    let dimension: number | undefined;
    if (this.isSelfEmbedding) {
      queries.push({ queryText: query });
    } else {
      const embedResult = await this.embedMessageContent(query);
      dimension = embedResult.dimension;
      queries.push(...embedResult.embeddings.map(queryVector => ({ queryVector })));
    }
    const { indexName } = await this.createObservationEmbeddingIndex(dimension);

    const vectorFilter: VectorFilter = { resource_id: resourceId };
    if (filter?.threadId) {
      vectorFilter.thread_id = filter.threadId;
    }
    if (filter?.observedAfter || filter?.observedBefore) {
      vectorFilter.observed_at = {
        ...(filter.observedAfter ? { $gt: filter.observedAfter.toISOString() } : {}),
        ...(filter.observedBefore ? { $lt: filter.observedBefore.toISOString() } : {}),
      };
    }

    const queryResults: Array<{
      threadId: string;
      score: number;
      groupId?: string;
      recordId?: string;
      range?: string;
      text?: string;
      observedAt?: Date;
    }> = [];

    await Promise.all(
      queries.map(async params => {
        // `queryText` is accepted only by self-embedding stores, so it is not on the shared
        // QueryVectorParams.
        const results = await this.vector!.query({
          indexName,
          ...params,
          topK,
          filter: vectorFilter,
        } as never);
        for (const r of results) {
          if (!r.metadata?.thread_id) {
            continue;
          }
          // Don't rely on the store having applied the filter: skip hits outside the scope.
          if (r.metadata.resource_id !== resourceId || (filter?.threadId && r.metadata.thread_id !== filter.threadId)) {
            continue;
          }

          const groupId = typeof r.metadata.group_id === 'string' ? r.metadata.group_id : undefined;
          if (!groupId) {
            continue;
          }

          queryResults.push({
            threadId: r.metadata.thread_id,
            score: r.score,
            groupId,
            recordId: typeof r.metadata.record_id === 'string' ? r.metadata.record_id : undefined,
            range: typeof r.metadata.range === 'string' ? r.metadata.range : undefined,
            text: typeof r.metadata.text === 'string' ? r.metadata.text : undefined,
            observedAt:
              typeof r.metadata.observed_at === 'string' || r.metadata.observed_at instanceof Date
                ? new Date(r.metadata.observed_at)
                : undefined,
          });
        }
      }),
    );

    const bestByGroup = new Map<string, (typeof queryResults)[0]>();
    for (const result of queryResults) {
      if (!result.groupId) {
        continue;
      }

      const existing = bestByGroup.get(result.groupId);
      if (!existing || result.score > existing.score) {
        bestByGroup.set(result.groupId, result);
      }
    }

    const results = [...bestByGroup.values()].sort((a, b) => b.score - a.score);

    return { results };
  }

  /**
   * Index a single observation group into the observation vector store.
   */
  public async indexObservation({
    text,
    groupId,
    range,
    threadId,
    resourceId,
    observedAt,
    recordId,
  }: {
    text: string;
    groupId: string;
    range: string;
    threadId: string;
    resourceId: string;
    observedAt?: Date;
    /** Observational memory record holding the group, so paging can read it directly. */
    recordId?: string;
  }): Promise<void> {
    if (!this.vector || (!this.embedder && !this.isSelfEmbedding)) return;

    // The store embeds these itself, so it receives the chunk texts. Chunking matches the
    // client-side path so one metadata entry lines up with one stored row.
    let chunks: string[];
    let embeddings: number[][] = [];
    let dimension: number | undefined;
    if (this.isSelfEmbedding) {
      chunks = this.chunkText(text);
      if (chunks.length === 0) {
        return;
      }
    } else {
      const embedResult = await this.embedMessageContent(text, { observationChunks: true });
      ({ chunks, embeddings, dimension } = embedResult);
      if (embeddings.length === 0 || dimension === undefined) {
        return;
      }
    }

    const { indexName } = await this.createObservationEmbeddingIndex(dimension);
    // Stable UUIDv8 IDs make retries safe even when a write succeeds but its acknowledgement is lost.
    // UUID formatting also supports vector stores that reject arbitrary string IDs.
    const ids: string[] = [];
    for (const [chunkIndex] of chunks.entries()) {
      const hash = Buffer.from(
        await globalThis.crypto.subtle.digest(
          'SHA-256',
          new TextEncoder().encode(JSON.stringify([resourceId, threadId, groupId, chunkIndex])),
        ),
      );
      hash[6] = (hash[6]! & 0x0f) | 0x80;
      hash[8] = (hash[8]! & 0x3f) | 0x80;
      const hex = hash.toString('hex', 0, 16);
      ids.push(`${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`);
    }

    const metadata = chunks.map(chunk => ({
      group_id: groupId,
      range,
      thread_id: threadId,
      resource_id: resourceId,
      observed_at: observedAt?.toISOString(),
      ...(recordId ? { record_id: recordId } : {}),
      text: chunk,
    }));

    if (this.isSelfEmbedding) {
      // `documents` is accepted only by self-embedding stores, so it is not on the shared
      // UpsertVectorParams.
      await this.vector.upsert({ indexName, ids, documents: chunks, metadata } as never);
    } else {
      await this.vector.upsert({ indexName, ids, vectors: embeddings, metadata });
    }
  }

  /**
   * Update per-record observational memory config overrides for a thread.
   * The provided config is deep-merged, so you only need to specify fields you want to change.
   *
   * @example
   * ```ts
   * await memory.updateObservationalMemoryConfig({
   *   threadId: 'thread-1',
   *   config: {
   *     observation: { messageTokens: 2000 },
   *     reflection: { observationTokens: 8000 },
   *   },
   * });
   * ```
   */
  public async updateObservationalMemoryConfig({
    threadId,
    resourceId,
    config,
  }: {
    threadId: string;
    resourceId?: string;
    config: Record<string, unknown>;
  }): Promise<void> {
    const omEngine = await this.omEngine;
    if (!omEngine) {
      throw new Error('Observational memory is not enabled');
    }
    await omEngine.updateRecordConfig(threadId, resourceId, config);
  }

  /**
   * Summarize one of this memory's threads in one shot.
   *
   * Loads the thread's messages from storage and runs `summarizeConversation()` over them —
   * Observational Memory's Observer plumbing as a standalone call. Nothing is written back to
   * memory: the summary and extracted values are returned to you (and to each extractor's
   * `onExtracted` hook), so you decide where they go. Works whether or not observational
   * memory is enabled on this instance.
   *
   * Use this when a session ends and you want a summary or structured extraction of the whole
   * conversation — for example a voice call at hang-up.
   *
   * Messages are loaded page-by-page starting from the newest, bounded by `lastMessages` and
   * `maxInputTokens`, so summarizing a very long thread doesn't read its entire history from
   * storage.
   *
   * @example
   * ```ts
   * const result = await memory.summarizeThread({
   *   model: 'openai/gpt-4.1-mini',
   *   threadId: call.threadId,
   *   instructions: 'Summarize this voicemail call for the business owner.',
   *   extract: [callSummaryExtractor],
   * });
   * ```
   */
  public async summarizeThread(
    opts: {
      threadId: string;
      resourceId?: string;
      /** Only summarize the last N messages of the thread. By default the whole thread is loaded, bounded by `maxInputTokens`. */
      lastMessages?: number;
      /**
       * Stop loading older messages once the collected messages exceed this estimated token count,
       * so very long threads don't get read from storage in full. The newest message is always
       * included. Defaults to 1,000,000 tokens.
       */
      maxInputTokens?: number;
    } & Omit<SummarizeConversationOptions, 'messages' | 'memory' | 'mastra' | 'threadId' | 'resourceId'>,
  ): Promise<SummarizeConversationResult> {
    const { lastMessages, maxInputTokens, ...summarizeOptions } = opts;
    // TODO: when Observational Memory is enabled on this instance, build the summary from the
    // thread's existing observations plus the still-unobserved messages instead of re-reading the
    // raw message history. https://github.com/mastra-ai/mastra/pull/19135#discussion_r3546310808
    const messages = await this.loadMessagesForSummarization({
      threadId: opts.threadId,
      resourceId: opts.resourceId,
      lastMessages,
      maxInputTokens: maxInputTokens ?? SUMMARIZE_THREAD_DEFAULTS.maxInputTokens,
      abortSignal: summarizeOptions.abortSignal,
    });
    return summarizeConversation({
      ...summarizeOptions,
      messages,
      memory: this,
      mastra: this._mastraInstance,
    });
  }

  /**
   * Load a thread's messages for `summarizeThread()` without reading the whole thread from
   * storage at once. Pages backwards from the newest message and stops once `lastMessages`
   * messages are collected or the estimated token count crosses `maxInputTokens` (the newest
   * message is always kept). Returns messages in chronological order.
   */
  private async loadMessagesForSummarization({
    threadId,
    resourceId,
    lastMessages,
    maxInputTokens,
    abortSignal,
  }: {
    threadId: string;
    resourceId?: string;
    lastMessages?: number;
    maxInputTokens: number;
    abortSignal?: AbortSignal;
  }): Promise<MastraDBMessage[]> {
    if (lastMessages !== undefined && lastMessages <= 0) return [];

    const tokenCounter = new TokenCounter();
    const collected: MastraDBMessage[] = [];
    let tokens = 0;
    let page = 0;

    while (true) {
      abortSignal?.throwIfAborted();

      // Each page is the next-older slice of the thread, returned in chronological order
      // (recall queries newest-first and reverses each page when no orderBy is given).
      const { messages: batch, hasMore } = await this.recall({
        threadId,
        resourceId,
        perPage: SUMMARIZE_THREAD_DEFAULTS.pageSize,
        page,
        includeTotal: false,
      });
      if (batch.length === 0) break;

      let reachedLimit = false;
      const kept: MastraDBMessage[] = [];
      for (let i = batch.length - 1; i >= 0; i--) {
        abortSignal?.throwIfAborted();

        const message = batch[i]!;
        if (lastMessages !== undefined && collected.length + kept.length >= lastMessages) {
          reachedLimit = true;
          break;
        }
        const messageTokens = tokenCounter.countMessage(message);
        if (collected.length + kept.length > 0 && tokens + messageTokens > maxInputTokens) {
          reachedLimit = true;
          break;
        }
        kept.unshift(message);
        tokens += messageTokens;
      }

      collected.unshift(...kept);
      if (reachedLimit || !hasMore) break;
      page++;
    }

    return collected;
  }

  /**
   * Check whether retrieval search (vector-based) is enabled.
   * Returns true when `retrieval: { vector: true }` and Memory has a vector store plus either an
   * embedder or a store that generates embeddings itself.
   */
  hasRetrievalSearch(retrieval: ObservationalMemoryOptions['retrieval']): boolean {
    if (!retrieval || retrieval === true) return false;
    return !!retrieval.vector && !!this.vector && (!!this.embedder || this.isSelfEmbedding);
  }

  public listTools(config?: MemoryConfigInternal): Record<string, ToolAction<any, any, any>> {
    const mergedConfig = this.getMergedThreadConfig(config);
    this.assertWorkingMemoryStateSignalsCompatibility(mergedConfig);
    const tools: Record<string, ToolAction<any, any, any>> = {};

    const workingMemoryConfig = mergedConfig.workingMemory;

    if (workingMemoryConfig?.enabled && workingMemoryConfig.agentManaged !== false && !mergedConfig.readOnly) {
      const { name, tool } = createWorkingMemoryTool(mergedConfig, {
        vNext: this.isVNextWorkingMemoryConfig(mergedConfig),
      });
      tools[name] = tool;
    }

    const omConfig = normalizeObservationalMemoryConfig(mergedConfig.observationalMemory);
    if (omConfig?.retrieval) {
      const retrievalScope =
        typeof omConfig.retrieval === 'object' ? (omConfig.retrieval.scope ?? 'resource') : 'resource';
      tools.recall = recallTool(mergedConfig, {
        retrievalScope,
        searchEnabled: this.hasRetrievalSearch(omConfig.retrieval),
        getOMEngine: async () => {
          const om = await this.omEngine;
          return om?.getStorage().supportsObservationalMemoryHistorySearch ? om : null;
        },
      });
    }

    return tools;
  }

  /**
   * Updates a list of messages and syncs the vector database for semantic recall.
   * When message content is updated, the corresponding vector embeddings are also updated
   * to ensure semantic recall stays in sync with the message content.
   *
   * @param messages - The list of messages to update (must include id, can include partial content)
   * @param memoryConfig - Optional memory configuration to determine if semantic recall is enabled
   * @returns The list of updated messages
   */
  public async updateMessages({
    messages,
    memoryConfig,
  }: {
    messages: (Partial<MastraDBMessage> & { id: string })[];
    memoryConfig?: MemoryConfigInternal;
  }): Promise<MastraDBMessage[]> {
    if (messages.length === 0) return [];

    const memoryStore = await this.getMemoryStore();
    const config = this.getMergedThreadConfig(memoryConfig);
    const existingResult = await memoryStore.listMessagesById({ messageIds: messages.map(message => message.id) });
    const existingById = new Map(existingResult.messages.map(message => [message.id, message]));

    // A caller may resend a whole message, but the stored timestamp is immutable: branch history
    // and observation cursors order by it, so only an unchanged value is accepted.
    for (const message of messages) {
      if (message.createdAt === undefined) continue;
      const stored = existingById.get(message.id)?.createdAt;
      if (!stored || new Date(message.createdAt).getTime() !== new Date(stored).getTime()) {
        throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'Message timestamps cannot be updated.');
      }
    }
    const resultingMessages = messages.flatMap(update => {
      const existing = existingById.get(update.id);
      if (!existing) return [];
      const content =
        update.content === undefined
          ? existing.content
          : {
              ...existing.content,
              ...update.content,
              ...(existing.content.metadata || update.content.metadata
                ? { metadata: { ...existing.content.metadata, ...update.content.metadata } }
                : {}),
            };
      return [{ ...existing, ...update, content } satisfies MastraDBMessage];
    });
    return this.withValidatedMessageMutation(memoryStore, resultingMessages, async () => {
      // Use effective content for filtering/empty-message decisions, but keep the
      // patch shape: forwarding omitted fields would overwrite concurrent edits.
      const existing = await memoryStore.listMessagesById({ messageIds: messages.map(m => m.id) });
      const existingById = new Map(existing.messages.map(m => [m.id, m]));
      // Text to index per edited message, read from the projected effective content so a
      // sparse patch does not hide stored text. Fields the patch sets take priority.
      const textForEmbeddingById = new Map<string, string | null>();
      const textFields = ['content', 'parts'] as const;
      const textOf = (
        content: Partial<Pick<MastraDBMessage['content'], (typeof textFields)[number]>>,
        fields: readonly (typeof textFields)[number][],
      ): string | null => {
        for (const field of fields) {
          const text =
            field === 'content'
              ? content.content?.trim()
                ? content.content
                : null
              : (content.parts ?? [])
                  .filter((part): part is TextPart => part?.type === 'text')
                  .map(part => part.text)
                  .join(' ')
                  .trim();
          if (text) return text;
        }
        return null;
      };
      messages = messages.flatMap(update => {
        const stored = existingById.get(update.id);
        if (!stored) return [];
        const effective = {
          ...stored,
          ...update,
          content:
            update.content === undefined
              ? stored.content
              : {
                  ...stored.content,
                  ...update.content,
                  metadata: { ...stored.content.metadata, ...update.content.metadata },
                },
        };
        const [projected] = this.prepareMessagesForPersistence([effective]);
        if (!projected) return [];
        if (update.content === undefined) {
          existingById.set(update.id, effective);
          return [update];
        }
        const content = {
          ...update.content,
          ...(update.content.parts !== undefined ? { parts: projected.content.parts } : {}),
          ...(update.content.content !== undefined ? { content: projected.content.content } : {}),
          ...(update.content.toolInvocations !== undefined
            ? { toolInvocations: projected.content.toolInvocations }
            : {}),
        };
        existingById.set(update.id, { ...effective, content: { ...effective.content, ...content } });
        const patched = textFields.filter(field => update.content?.[field] !== undefined);
        if (patched.length > 0) {
          const omitted = textFields.filter(field => !patched.includes(field));
          // Fall back to stored text only when the projection hid the patched text, not
          // when the edit cleared it.
          const text =
            textOf(projected.content, patched) ??
            (textOf(update.content, patched) ? textOf(projected.content, omitted) : null);
          // A message with no text is indexed by its tool results, as on save (#33674).
          const toolText =
            text === null
              ? extractMessageEmbeddingText({
                  ...effective,
                  content: {
                    format: 2,
                    parts: (projected.content.parts ?? []).filter(part => part.type === 'tool-invocation'),
                  },
                } as MastraDBMessage)
              : null;
          textForEmbeddingById.set(update.id, text ?? toolText);
        }
        return [{ ...update, content }];
      });
      if (messages.length === 0) return [];

      // Storage first: a rejected update must leave the vectors untouched.
      const updatedMessages = await memoryStore.updateMessages({ messages });

      // Update vector database if semantic recall is enabled and any messages have text updates
      if (this.vector && config.semanticRecall) {
        const messagesWithTextUpdates = [...textForEmbeddingById.keys()].map(id => ({ id }));

        if (messagesWithTextUpdates.length > 0) {
          // Reuse the pre-update rows for vector metadata.
          const existingMessagesMap = new Map(existing.messages.map(m => [m.id, m]));

          // Old rows go for every edited message: cleared text leaves nothing to index, and new text
          // can have fewer chunks or land in another index if the embedding model changed.
          const messageIdsNeedingDeletion = new Set<string>();
          const items: MessageEmbeddingItem[] = [];
          for (const { id } of messagesWithTextUpdates) {
            const existingMessage = existingMessagesMap.get(id);
            if (!existingMessage) continue;
            messageIdsNeedingDeletion.add(id);
            const text = textForEmbeddingById.get(id);
            if (text) items.push({ message: existingMessage, text });
          }

          // Embed before deleting, so a failed embedding call leaves the old rows searchable.
          const rows = await this.buildMessageVectorRows({ items });

          if (messageIdsNeedingDeletion.size > 0) {
            try {
              const memoryIndexes = await this.getMemoryVectorIndexes([this.messageIndexPrefix]);
              const idsToDelete = [...messageIdsNeedingDeletion];

              await Promise.all(
                memoryIndexes.map(async indexName => {
                  for (let i = 0; i < idsToDelete.length; i += VECTOR_DELETE_BATCH_SIZE) {
                    const batch = idsToDelete.slice(i, i + VECTOR_DELETE_BATCH_SIZE);
                    try {
                      await this.vector!.deleteVectors({
                        indexName,
                        filter: { message_id: { $in: batch } },
                      });
                    } catch {
                      this.logger.debug('Failed to delete vector batch, skipping', { indexName, batchOffset: i });
                    }
                  }
                }),
              );
            } catch {
              this.logger.debug('Failed to clean up old vectors during message update');
            }
          }

          await this.writeMessageVectorRows({ rows, config });
        }
      }

      return updatedMessages;
    });
  }

  /**
   * Deletes one or more messages
   * @param input - Must be an array containing either:
   *   - Message ID strings
   *   - Message objects with 'id' properties
   * @returns Promise that resolves when all messages are deleted
   */
  public async deleteMessages(
    input: MessageDeleteInput,
    observabilityContext?: Partial<ObservabilityContext>,
  ): Promise<void> {
    // Normalize input to messageIds before creating span to avoid leaking full message objects into traces
    let messageIds: string[];

    if (!Array.isArray(input)) {
      throw new Error('Invalid input: must be an array of message IDs or message objects');
    }

    if (input.length === 0) {
      return;
    }

    messageIds = input.map(item => {
      if (typeof item === 'string') {
        return item;
      } else if (item && typeof item === 'object' && 'id' in item) {
        return item.id;
      }
      throw new Error('Invalid input: array items must be strings or objects with an id property');
    });

    const invalidIds = messageIds.filter(id => !id || typeof id !== 'string');
    if (invalidIds.length > 0) {
      throw new Error('All message IDs must be non-empty strings');
    }

    const span = this.createMemorySpan('delete', observabilityContext, undefined, {
      messageCount: messageIds.length,
    });

    try {
      const memoryStore = await this.getMemoryStore();
      let deleted = false;
      for (let attempt = 0; attempt < Memory.BRANCH_ID_COLLISION_RETRIES && !deleted; attempt += 1) {
        const storedMessages = await memoryStore.listMessagesById({ messageIds });
        const resourceIds = [
          ...new Set(
            storedMessages.messages.map(message => message.resourceId).filter((id): id is string => Boolean(id)),
          ),
        ].sort();
        await this.withBranchMutationLocks(
          (
            await this.getBranchMutationThreadLockKeys(
              memoryStore,
              storedMessages.messages.map(message => message.threadId),
            )
          ).concat(messageIds.map(id => `message:${id}`)),
          async () => {
            const refreshedMessages = await memoryStore.listMessagesById({ messageIds });
            const refreshedResourceIds = [
              ...new Set(
                refreshedMessages.messages.map(message => message.resourceId).filter((id): id is string => Boolean(id)),
              ),
            ].sort();
            if (!isDeepStrictEqual(resourceIds, refreshedResourceIds)) return;

            await this.assertMessagesCanBeDeleted(memoryStore, refreshedMessages.messages);
            await memoryStore.deleteMessages(messageIds);
            if (this.vector) this.trackVectorCleanup(this.deleteMessageVectors(messageIds));
            deleted = true;
          },
        );
      }
      if (!deleted) {
        throw createThreadBranchError(
          'BRANCH_MUTATION_CONFLICT',
          'Message ownership changed repeatedly while validating deletion.',
        );
      }

      span?.end({ output: { success: true }, attributes: { messageCount: messageIds.length } });
    } catch (error) {
      span?.error({ error: error as Error, endSpan: true });
      throw error;
    }
  }

  /**
   * Deletes vector embeddings for specific messages.
   * This is called internally by deleteMessages to clean up orphaned vectors.
   * Only the message indexes are touched, because observation vectors can hold
   * text of other messages of the thread.
   *
   * @param messageIds - The IDs of the messages whose vectors should be deleted
   */
  private async deleteMessageVectors(messageIds: string[]): Promise<void> {
    try {
      const memoryIndexes = await this.getMemoryVectorIndexes([this.messageIndexPrefix]);

      await Promise.all(
        memoryIndexes.map(async (indexName: string) => {
          for (let i = 0; i < messageIds.length; i += VECTOR_DELETE_BATCH_SIZE) {
            const batch = messageIds.slice(i, i + VECTOR_DELETE_BATCH_SIZE);
            try {
              await this.vector!.deleteVectors({
                indexName,
                filter: { message_id: { $in: batch } },
              });
            } catch {
              this.logger.debug('Failed to delete vector batch, skipping', { indexName, batchOffset: i });
            }
          }
        }),
      );
    } catch {
      this.logger.debug('Failed to clean up vectors for deleted messages');
    }
  }

  /**
   * Clone a thread and its messages to create a new independent thread.
   * The cloned thread will have metadata tracking its source.
   *
   * If semantic recall is enabled, the cloned messages will also be embedded
   * and added to the vector store for semantic search.
   *
   * @param args - Clone configuration options
   * @param args.sourceThreadId - ID of the thread to clone
   * @param args.newThreadId - ID for the new cloned thread (if not provided, a random UUID will be generated)
   * @param args.resourceId - Resource ID for the new thread (defaults to source thread's resourceId)
   * @param args.title - Title for the new cloned thread
   * @param args.metadata - Additional metadata to merge with clone metadata
   * @param args.options - Options for filtering which messages to include. Without a filter or
   *   limit, every message is copied.
   * @param args.options.messageLimit - Maximum number of messages to copy (from most recent)
   * @param args.options.messageFilter - Filter messages by date range or specific IDs. With a filter
   *   or limit, the source thread's observations are not copied, since they also cover messages
   *   that were left out.
   * @param args.options.contextWindowOnly - With observational memory, copy only the messages after
   *   `lastObservedAt`, the ones still in the context window. Can't be combined with `messageFilter`
   *   or `messageLimit`.
   * @param memoryConfig - Optional memory configuration override
   * @returns The newly created thread and the cloned messages
   *
   * @example
   * ```typescript
   * // Clone entire thread
   * const { thread, clonedMessages } = await memory.cloneThread({
   *   sourceThreadId: 'thread-123',
   * });
   *
   * // Clone with custom ID
   * const { thread, clonedMessages } = await memory.cloneThread({
   *   sourceThreadId: 'thread-123',
   *   newThreadId: 'my-custom-thread-id',
   * });
   *
   * // Clone with message limit
   * const { thread, clonedMessages } = await memory.cloneThread({
   *   sourceThreadId: 'thread-123',
   *   title: 'My cloned conversation',
   *   options: {
   *     messageLimit: 10, // Only clone last 10 messages
   *   },
   * });
   *
   * // Clone with date filter
   * const { thread, clonedMessages } = await memory.cloneThread({
   *   sourceThreadId: 'thread-123',
   *   options: {
   *     messageFilter: {
   *       startDate: new Date('2024-01-01'),
   *       endDate: new Date('2024-06-01'),
   *     },
   *   },
   * });
   * ```
   */
  public async cloneThread(
    args: StorageCloneThreadInput,
    memoryConfig?: MemoryConfigInternal,
  ): Promise<StorageCloneThreadOutput> {
    const result = await this.copyThread(args, memoryConfig);

    // The copy happened inside the store; read the new thread's messages back only
    // because this method's contract returns them.
    const memoryStore = await this.getMemoryStore();
    const { messages } = await memoryStore.listMessages({
      threadId: result.thread.id,
      resourceId: result.thread.resourceId,
      perPage: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    return { ...result, clonedMessages: messages };
  }

  /**
   * Copies a thread with all its messages to a new thread without returning the
   * message payloads. Working memory, observational memory, and semantic-recall
   * embeddings are carried over exactly as with `cloneThread`; the only difference
   * is that message content never has to be held in the Node heap at once.
   *
   * Use this instead of `cloneThread` when only the new thread id is needed
   * (e.g. forking a conversation for a subagent).
   *
   * @param args - Clone parameters, same as `cloneThread`
   * @param memoryConfig - Optional memory configuration override
   * @returns The newly created thread and the source→new message id map
   */
  public override async copyThread(
    args: StorageCloneThreadInput,
    memoryConfig?: MemoryConfigInternal,
  ): Promise<StorageCopyThreadOutput> {
    assertNoReservedThreadBranchMetadata(args.metadata);
    const memoryStore = await this.getMemoryStore();
    const sourceThreadRaw = await memoryStore.getThreadById({ threadId: args.sourceThreadId });
    if (sourceThreadRaw && parseThreadBranchMetadata(sourceThreadRaw)?.state === 'pending') {
      throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
    }
    const config = this.getMergedThreadConfig(memoryConfig);
    const participation = await getThreadBranchParticipation(memoryStore, args.sourceThreadId);

    // Fetch source thread once for the context-window filter, working memory and OM cloning
    const sourceThread = await this.getThreadById({ threadId: args.sourceThreadId });
    const sourceResourceId = sourceThread?.resourceId;

    // The record the configured engine reads for context. One read sets both the message cutoff
    // and the observations copied, so a concurrent change can't pair one with another's snapshot.
    // Copied, because some stores hand back the live record and update it in place.
    const omEngine = await this.omEngine;
    const liveContextOM =
      omEngine && sourceResourceId ? await omEngine.getRecord(args.sourceThreadId, sourceResourceId) : null;
    const contextOM = liveContextOM ? structuredClone(liveContextOM) : null;

    const copyArgs = this.withContextWindowFilter(args, contextOM);
    const result = participation.participant
      ? await this.copyReachableBranchHistory(memoryStore, copyArgs, sourceThreadRaw!)
      : await memoryStore.copyThread(copyArgs);

    // Copy working memory from source thread to cloned thread.
    // Thread-scoped: always copy since each thread has its own working memory.
    // Resource-scoped: only copy when the clone uses a different resourceId (same resourceId shares memory naturally).
    // Resource-scoped copies overwrite the destination resource's working memory; remember what
    // was there so a later failure can put it back.
    let priorDestinationResourceWm: string | null | undefined;
    if (config.workingMemory?.enabled) {
      const scope = config.workingMemory.scope || 'resource';
      const shouldCopy =
        scope === 'thread' || (scope === 'resource' && args.resourceId && args.resourceId !== sourceResourceId);

      if (shouldCopy) {
        const sourceWm = await this.getWorkingMemory({
          threadId: args.sourceThreadId,
          resourceId: sourceResourceId,
          memoryConfig,
        });
        if (sourceWm) {
          if (scope === 'resource') {
            const destResource = await memoryStore.getResourceById({ resourceId: result.thread.resourceId });
            priorDestinationResourceWm = destResource?.workingMemory ?? null;
          }
          await this.updateWorkingMemory({
            threadId: result.thread.id,
            resourceId: result.thread.resourceId,
            workingMemory: sourceWm,
            memoryConfig,
          });
        }
      }
    }

    // Clone observational memory if supported.
    // Thread-scoped: always clone since each thread has its own OM.
    // Resource-scoped: only clone when the resourceId changes (same resourceId shares OM naturally).
    if (memoryStore.supportsObservationalMemory && sourceResourceId) {
      try {
        const partialCopy = args.options?.messageFilter !== undefined || !!args.options?.messageLimit;
        await this.cloneObservationalMemory(
          memoryStore,
          args.sourceThreadId,
          sourceResourceId,
          result,
          contextOM,
          partialCopy,
        );
      } catch (error) {
        await this.rollbackCopiedThread(memoryStore, result.thread, 'OM clone', false, priorDestinationResourceWm);
        throw error;
      }
    }

    // Batches through the new thread so large threads are embedded without loading every payload at once.
    if (this.vector && (this.embedder || this.isSelfEmbedding) && config.semanticRecall) {
      try {
        await this.embedCopiedMessagesInBatches(memoryStore, result, config);
      } catch (error) {
        // Earlier batches may already be upserted; drop them with the thread so a retry with the
        // same newThreadId doesn't collide with a half-built copy.
        await this.rollbackCopiedThread(memoryStore, result.thread, 'embedding', true, priorDestinationResourceWm);
        throw error;
      }
    }

    return { ...result, thread: sanitizeThread(result.thread) };
  }

  private async copyReachableBranchHistory(
    memoryStore: MemoryStorage,
    args: StorageCloneThreadInput,
    sourceThread: StorageThreadType,
  ): Promise<StorageCopyThreadOutput> {
    const destinationThreadId = args.newThreadId ?? this.generateId();
    if (await memoryStore.getThreadById({ threadId: destinationThreadId })) {
      throw new Error(`Thread with id ${destinationThreadId} already exists`);
    }

    const filter = args.options?.messageFilter;
    const logicalResult = await queryThreadMessages(memoryStore, {
      threadId: args.sourceThreadId,
      resourceId: sourceThread.resourceId,
      perPage: false,
      includeTotal: false,
      orderBy: { field: 'createdAt', direction: 'ASC' },
      ...(filter?.startDate || filter?.endDate
        ? {
            filter: {
              dateRange: {
                ...(filter.startDate ? { start: filter.startDate } : {}),
                ...(filter.endDate ? { end: filter.endDate } : {}),
              },
            },
          }
        : {}),
    });

    let selectedMessages = logicalResult.messages;
    if (filter?.messageIds) {
      const selectedIds = new Set(filter.messageIds);
      selectedMessages = selectedMessages.filter(message => selectedIds.has(message.id));
    }
    if (
      args.options?.messageLimit &&
      args.options.messageLimit > 0 &&
      selectedMessages.length > args.options.messageLimit
    ) {
      selectedMessages = selectedMessages.slice(-args.options.messageLimit);
    }

    const now = new Date();
    const lastMessageId = selectedMessages.at(-1)?.id;
    const thread: StorageThreadType = {
      id: destinationThreadId,
      resourceId: args.resourceId || sourceThread.resourceId,
      title: args.title || (sourceThread.title ? `Clone of ${sourceThread.title}` : undefined),
      metadata: {
        ...args.metadata,
        clone: {
          sourceThreadId: args.sourceThreadId,
          clonedAt: now,
          ...(lastMessageId ? { lastMessageId } : {}),
        } satisfies ThreadCloneMetadata,
      },
      createdAt: now,
      updatedAt: now,
    };

    const messageIdMap: Record<string, string> = {};
    const copiedMessages = selectedMessages.map(message => {
      const id = this.generateId();
      messageIdMap[message.id] = id;
      return {
        ...message,
        id,
        threadId: destinationThreadId,
        resourceId: thread.resourceId,
      };
    });

    await memoryStore.saveThread({ thread });
    try {
      if (copiedMessages.length > 0) await memoryStore.saveMessages({ messages: copiedMessages });
    } catch (error) {
      await memoryStore.deleteThread({ threadId: destinationThreadId });
      throw error;
    }

    return { thread, messageIdMap };
  }

  /**
   * Best-effort compensation when a later step of copyThread fails after the destination thread
   * was persisted. deleteThread removes the thread, its messages and thread-scoped working memory.
   * `priorDestinationResourceWm` is the destination resource's working memory before the copy
   * overwrote it (`null` = none existed); when defined it is restored. When `afterOmClone` is set the OM step already succeeded, so the thread-scoped OM record and
   * any vectors written so far are dropped too. Resource-scoped OM is left alone: it may be
   * shared with a pre-existing resource and isn't safe to clear blindly.
   */
  private async rollbackCopiedThread(
    memoryStore: MemoryStorage,
    thread: StorageThreadType,
    failedStep: string,
    afterOmClone: boolean,
    priorDestinationResourceWm: string | null | undefined,
  ): Promise<void> {
    const threadId = thread.id;
    try {
      await memoryStore.deleteThread({ threadId });
    } catch (rollbackError) {
      this.logger.error(`Failed to rollback copied thread after ${failedStep} failure`, rollbackError);
    }
    if (priorDestinationResourceWm !== undefined) {
      try {
        // '' reads back as "no working memory", matching a resource that had none before the copy.
        await memoryStore.updateResource({
          resourceId: thread.resourceId,
          workingMemory: priorDestinationResourceWm ?? '',
        });
      } catch (rollbackError) {
        this.logger.error(`Failed to restore resource working memory after ${failedStep} failure`, rollbackError);
      }
    }
    if (!afterOmClone) return;
    if (memoryStore.supportsObservationalMemory) {
      try {
        await memoryStore.clearObservationalMemory(threadId, thread.resourceId);
      } catch (rollbackError) {
        this.logger.error(`Failed to rollback copied thread OM after ${failedStep} failure`, rollbackError);
      }
    }
    try {
      const messageIndexes = await this.getMemoryVectorIndexes([this.messageIndexPrefix]);
      await Promise.all(
        messageIndexes.map(indexName => this.vector!.deleteVectors({ indexName, filter: { thread_id: threadId } })),
      );
    } catch (rollbackError) {
      this.logger.error(`Failed to rollback copied thread vectors after ${failedStep} failure`, rollbackError);
    }
  }

  private static readonly CLONE_EMBED_PAGE_SIZE = 100;

  private async embedCopiedMessagesInBatches(
    memoryStore: MemoryStorage,
    copied: StorageCopyThreadOutput,
    config: MemoryConfigInternal,
  ): Promise<void> {
    const size = Memory.CLONE_EMBED_PAGE_SIZE;
    const copiedIds = Object.values(copied.messageIdMap ?? {});

    if (copiedIds.length > 0) {
      // Fetch by destination id: copied rows keep the source createdAt, so createdAt-ordered
      // OFFSET paging is not stable across ties and could skip or double-embed a message.
      for (let i = 0; i < copiedIds.length; i += size) {
        const { messages } = await memoryStore.listMessagesById({ messageIds: copiedIds.slice(i, i + size) });
        if (messages.length > 0) {
          await this.embedClonedMessages(messages, config);
        }
      }
      return;
    }

    // Custom adapters that don't report a messageIdMap fall through the base copyThread, whose
    // cloneThread already hydrated every message, so one unbounded read is no worse than the copy
    // itself and — unlike createdAt-ordered OFFSET paging — cannot skip or repeat tied rows.
    const { messages } = await memoryStore.listMessages({
      threadId: copied.thread.id,
      resourceId: copied.thread.resourceId,
      perPage: false,
      includeTotal: false,
    });
    for (let i = 0; i < messages.length; i += size) {
      await this.embedClonedMessages(messages.slice(i, i + size), config);
    }
  }

  public async updateThreadResourceId(input: {
    threadId: string;
    resourceId: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStore = await this.getMemoryStore();
    return this.withBranchMutationLocks(await this.getBranchMutationThreadLockKeys(memoryStore, [input.threadId]), () =>
      this.updateThreadResourceIdUnderLock(input),
    );
  }

  private async updateThreadResourceIdUnderLock({
    threadId,
    resourceId,
    memoryConfig,
  }: {
    threadId: string;
    resourceId: string;
    memoryConfig?: MemoryConfigInternal;
  }): Promise<StorageThreadType> {
    const memoryStore = await this.getMemoryStore();
    const existingRaw = await memoryStore.getThreadById({ threadId });
    const existingBranch = existingRaw ? parseThreadBranchMetadata(existingRaw) : null;
    if (existingBranch?.state === 'pending') {
      throw createThreadBranchError('BRANCH_NOT_FOUND', 'The requested thread branch is unavailable.');
    }
    const hasReadyDescendants = existingRaw ? await hasChildThread(memoryStore, existingRaw, 'ready') : false;
    if ((existingBranch || hasReadyDescendants) && existingRaw?.resourceId !== resourceId) {
      throw createThreadBranchError('BRANCH_MUTATION_CONFLICT', 'A branch lineage member cannot change resources.');
    }

    const config = this.getMergedThreadConfig(memoryConfig);
    const migratesVectors = Boolean(this.vector && (this.embedder || this.isSelfEmbedding) && config.semanticRecall);

    // Preserve the storage no-op contract when there is no vector migration to worry about:
    // if the thread already belongs to the target resource there is nothing to move, so return
    // it untouched. When a vector store is attached we deliberately do NOT short-circuit on
    // a same-resource call, because a previous attempt may have committed the storage move but
    // failed to migrate the vectors — short-circuiting there would make the documented retry a
    // no-op and leave the vectors stale. Re-running the (idempotent) migration repairs that state.
    if (!this.vector) {
      const existing = await memoryStore.getThreadById({ threadId });
      if (existing && existing.resourceId === resourceId) {
        return sanitizeThread(existing);
      }
    }

    const thread = await memoryStore.updateThreadResourceId({ threadId, resourceId });

    // Migrate semantic-recall message vectors so resource-scoped retrieval keeps
    // surfacing the thread's messages under the new resourceId. The storage
    // transfer already updated each message row's resource_id, so re-embedding
    // the fetched messages rewrites the vector metadata with the new owner.
    if (migratesVectors) {
      try {
        const { messages } = await memoryStore.listMessages({ threadId, perPage: false });
        // Embed before deleting, so a failed embedding call leaves the old rows searchable.
        const rows = await this.buildMessageVectorRows({ items: messages.map(message => ({ message })) });
        const messageIndexes = await this.getMemoryVectorIndexes([this.messageIndexPrefix]);
        await Promise.all(
          messageIndexes.map(async indexName => {
            await this.vector!.deleteVectors({ indexName, filter: { thread_id: threadId } });
          }),
        );
        await this.writeMessageVectorRows({ rows, config });
      } catch (error) {
        // The storage transfer already committed, but if vector migration fails the thread's
        // messages can become unrecallable under resource-scoped semantic recall while the
        // caller believes the transfer fully succeeded. Surface the failure instead of
        // swallowing it so the caller can retry the migration rather than silently losing recall.
        this.logger.error('Failed to migrate semantic-recall vectors during thread transfer', {
          threadId,
          resourceId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error(
          `Thread "${threadId}" was transferred to resource "${resourceId}", but migrating its ` +
            `semantic-recall vectors failed. The thread's messages may not surface under resource-scoped ` +
            `recall until the vectors are re-indexed. Cause: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    if (this.vector) {
      try {
        await this.moveObservationVectors(threadId, resourceId);
      } catch (error) {
        this.logger.error('Failed to move observation vectors during thread transfer', {
          threadId,
          resourceId,
          error: error instanceof Error ? error.message : String(error),
        });
        throw new Error(
          `Thread "${threadId}" was transferred to resource "${resourceId}", but moving its ` +
            `observation vectors failed. Its observations may not surface in recall search under the new ` +
            `resource until the transfer is retried. Cause: ${error instanceof Error ? error.message : String(error)}`,
          { cause: error },
        );
      }
    }

    return sanitizeThread(thread);
  }

  /**
   * Re-tag a thread's observation vectors with its new resource. Recall search filters
   * observations by `resource_id`, so untouched vectors would hide the thread's past
   * observations under the new owner. Each vector is updated on its own with its metadata
   * merged, because filter-based updates replace the whole metadata object on some stores.
   */
  private async moveObservationVectors(threadId: string, resourceId: string): Promise<void> {
    const vector = this.vector!;
    const indexes = await this.getMemoryVectorIndexes([this.observationIndexPrefix]);
    for (const indexName of indexes) {
      // A self-embedding store keeps its vectors itself and does not return them, so its rows are
      // read by text and re-tagged by metadata alone.
      const selfEmbedded = this.isSelfEmbedding && indexName === this.getObservationEmbeddingIndexName();
      let readParams: Record<string, unknown>;
      if (selfEmbedded) {
        // Any text works: the filter picks the rows and the ranking is not used.
        readParams = { queryText: 'observations' };
      } else {
        const { dimension } = await vector.describeIndex({ indexName });
        // Most stores need a query vector even for a metadata-filtered read; any unit vector will do.
        readParams = {
          queryVector: Array.from({ length: dimension }, (_, i) => (i === 0 ? 1 : 0)),
          includeVector: true,
        };
      }
      const moved = new Set<string>();
      // Eventually consistent stores may keep returning an updated page for minutes.
      // Bound the whole index migration, including retries across multiple pages.
      const deadline = Date.now() + 120_000;
      let retryDelayMs = 1_000;
      let complete = false;
      migration: while (Date.now() < deadline) {
        // `queryText` is accepted only by self-embedding stores, so it is not on the shared
        // QueryVectorParams.
        const stale = await vector.query({
          indexName,
          ...readParams,
          // Vectorize caps topK at 20 when values and metadata are returned.
          topK: 20,
          filter: { thread_id: threadId, resource_id: { $ne: resourceId } },
        } as never);
        if (stale.length === 0) {
          complete = true;
          break;
        }
        const pending = stale.filter(result => !moved.has(result.id));
        if (pending.length === 0) {
          const delayMs = Math.min(retryDelayMs, Math.max(0, deadline - Date.now()));
          await new Promise(resolve => setTimeout(resolve, delayMs));
          retryDelayMs = Math.min(retryDelayMs * 2, 30_000);
          continue;
        }
        retryDelayMs = 1_000;
        for (const result of pending) {
          // A slow query or earlier updates can use up the budget mid-page. Start no new write after
          // the deadline; completed updates stay in place so a same-resource retry finishes the rest.
          if (Date.now() >= deadline) break migration;
          moved.add(result.id);
          // Stores that replace metadata would drop thread_id/group_id if we wrote resource_id alone.
          if (!result.metadata) {
            this.logger.warn('Skipping observation vector without metadata during thread transfer', {
              indexName,
              id: result.id,
            });
            continue;
          }
          await vector.updateVector({
            indexName,
            id: result.id,
            // Some stores (Vectorize) reject metadata-only updates, so send the existing values back.
            update: {
              metadata: { ...result.metadata, resource_id: resourceId },
              ...(result.vector ? { vector: result.vector } : {}),
            },
          });
        }
      }
      if (!complete) {
        throw new Error(
          `Observation vector migration in index "${indexName}" did not complete within 120 seconds ` +
            `(${moved.size} vector IDs processed). The store may still be returning stale results; retry the transfer.`,
        );
      }
    }
  }

  /**
   * With observational memory, the context window is the observations plus the messages created
   * after `lastObservedAt`, read from the record the configured engine reads (`contextOM`), as
   * `getContext` does. When the caller asks for `contextWindowOnly`, copy only those messages: the
   * observations carry the rest. Otherwise copy what the caller's filter or limit selects, or every
   * message. `contextWindowOnly` is `Memory`'s own option and never reaches the storage copy.
   */
  private withContextWindowFilter(
    args: StorageCloneThreadInput,
    contextOM: ObservationalMemoryRecord | null,
  ): StorageCloneThreadInput {
    const { contextWindowOnly, ...options } = args.options ?? {};
    if (contextWindowOnly && (options.messageFilter !== undefined || options.messageLimit !== undefined)) {
      throw new Error(
        'cloneThread: contextWindowOnly copies only the messages in the context window and cannot be combined with messageFilter or messageLimit',
      );
    }
    const storageArgs = args.options ? { ...args, options } : args;
    if (!contextWindowOnly || !contextOM?.lastObservedAt) return storageArgs;

    const startDate = new Date(new Date(contextOM.lastObservedAt).getTime() + 1);
    return { ...storageArgs, options: { ...options, messageFilter: { startDate } } };
  }

  /**
   * Clone observational memory records when cloning a thread.
   * Thread-scoped: always cloned to the new thread.
   * Resource-scoped: cloned only when the resourceId changes (same resourceId shares OM naturally).
   * All stored message/thread IDs are remapped to the cloned IDs.
   * Not cloned for a `partialCopy` (the caller's own filter or limit): the observations would
   * describe messages the copy leaves out, and they can't be trimmed to the copied ones.
   */
  private async cloneObservationalMemory(
    memoryStore: MemoryStorage,
    sourceThreadId: string,
    sourceResourceId: string,
    result: StorageCopyThreadOutput,
    contextOM: ObservationalMemoryRecord | null,
    partialCopy: boolean,
  ): Promise<void> {
    // Copy the record that set the message cutoff, so the clone's observations match its messages
    // even if the source changes during the copy. Without a configured engine, look up
    // thread-scoped OM first (threadId + resourceId), then resource-scoped (null + resourceId).
    let sourceOM = contextOM;
    if (!sourceOM) {
      sourceOM = await memoryStore.getObservationalMemory(sourceThreadId, sourceResourceId);
    }
    if (!sourceOM) {
      sourceOM = await memoryStore.getObservationalMemory(null, sourceResourceId);
    }
    if (!sourceOM) return;

    const clonedThreadId = result.thread.id;
    const clonedResourceId = result.thread.resourceId;
    const resourceChanged = clonedResourceId !== sourceResourceId;

    // Resource-scoped OM with same resourceId: shared naturally, no clone needed
    if (sourceOM.scope === 'resource' && !resourceChanged) return;

    if (partialCopy) {
      await removeThreadObservationState(memoryStore, clonedThreadId, { extractedValues: true });
      return;
    }

    // Build source → clone message ID map
    const messageIdMap = result.messageIdMap ?? {};
    const hasher = await this.hasher;

    const cloned = remapObservationalMemoryRecord(sourceOM, {
      newThreadId: sourceOM.scope === 'thread' ? clonedThreadId : null,
      newResourceId: clonedResourceId,
      messageIdMap,
      sourceThreadId: resourceChanged ? sourceThreadId : undefined,
      clonedThreadId: resourceChanged ? clonedThreadId : undefined,
      hasher: resourceChanged ? hasher : undefined,
    });
    const now = new Date();
    cloned.id = crypto.randomUUID();
    cloned.createdAt = now;
    cloned.updatedAt = now;
    // The clone starts live even if the source generation it was read from has since been
    // replaced by a reflection; that source's `supersededBy` must not carry over.
    cloned.supersededBy = null;
    await memoryStore.insertObservationalMemoryRecord(cloned);
  }

  /**
   * Embed cloned messages for semantic recall. Cloned messages have new ids, so they get rows of
   * their own next to the source thread's rows.
   */
  private async embedClonedMessages(messages: MastraDBMessage[], config: MemoryConfigInternal): Promise<void> {
    // A self-embedding store needs no embedder: it receives the text and embeds it itself.
    if (!this.vector || (!this.embedder && !this.isSelfEmbedding)) {
      return;
    }

    await this.writeMessageVectors({ items: messages.map(message => ({ message })), config });
  }

  /**
   * Get the clone metadata from a thread if it was cloned from another thread.
   *
   * @param thread - The thread to check
   * @returns The clone metadata if the thread is a clone, null otherwise
   *
   * @example
   * ```typescript
   * const thread = await memory.getThreadById({ threadId: 'thread-123' });
   * const cloneInfo = memory.getCloneMetadata(thread);
   * if (cloneInfo) {
   *   console.log(`This thread was cloned from ${cloneInfo.sourceThreadId}`);
   * }
   * ```
   */
  public getCloneMetadata(thread: StorageThreadType | null): ThreadCloneMetadata | null {
    if (!thread?.metadata?.clone) {
      return null;
    }
    return thread.metadata.clone as ThreadCloneMetadata;
  }

  /**
   * Check if a thread is a clone of another thread.
   *
   * @param thread - The thread to check
   * @returns True if the thread is a clone, false otherwise
   *
   * @example
   * ```typescript
   * const thread = await memory.getThreadById({ threadId: 'thread-123' });
   * if (memory.isClone(thread)) {
   *   console.log('This is a cloned thread');
   * }
   * ```
   */
  public isClone(thread: StorageThreadType | null): boolean {
    return this.getCloneMetadata(thread) !== null;
  }

  /**
   * Get the source thread that a cloned thread was created from.
   *
   * @param threadId - ID of the cloned thread
   * @returns The source thread if found, null if the thread is not a clone or source doesn't exist
   *
   * @example
   * ```typescript
   * const sourceThread = await memory.getSourceThread('cloned-thread-123');
   * if (sourceThread) {
   *   console.log(`Original thread: ${sourceThread.title}`);
   * }
   * ```
   */
  public async getSourceThread(threadId: string): Promise<StorageThreadType | null> {
    const thread = await this.getThreadById({ threadId });
    const cloneMetadata = this.getCloneMetadata(thread);

    if (!cloneMetadata) {
      return null;
    }

    return this.getThreadById({ threadId: cloneMetadata.sourceThreadId });
  }

  /**
   * List all threads that were cloned from a specific source thread.
   *
   * @param sourceThreadId - ID of the source thread
   * @param resourceId - Optional resource ID to filter by
   * @returns Array of threads that are clones of the source thread
   *
   * @example
   * ```typescript
   * const clones = await memory.listClones('original-thread-123', 'user-456');
   * console.log(`Found ${clones.length} clones of this thread`);
   * ```
   */
  public async listClones(sourceThreadId: string, resourceId?: string): Promise<StorageThreadType[]> {
    // If resourceId is provided, use it to scope the search
    // Otherwise, get the source thread's resourceId
    let targetResourceId = resourceId;

    if (!targetResourceId) {
      const sourceThread = await this.getThreadById({ threadId: sourceThreadId });
      if (!sourceThread) {
        return [];
      }
      targetResourceId = sourceThread.resourceId;
    }

    // List all threads for the resource and filter for clones
    const { threads } = await this.listThreads({
      filter: { resourceId: targetResourceId },
      perPage: false, // Get all threads
    });

    return threads.filter(thread => {
      const cloneMetadata = this.getCloneMetadata(thread);
      return cloneMetadata?.sourceThreadId === sourceThreadId;
    });
  }

  /**
   * Get the clone history chain for a thread (all ancestors back to the original).
   *
   * @param threadId - ID of the thread to get history for
   * @returns Array of threads from oldest ancestor to the given thread (inclusive)
   *
   * @example
   * ```typescript
   * const history = await memory.getCloneHistory('deeply-cloned-thread');
   * // Returns: [originalThread, firstClone, secondClone, deeplyClonedThread]
   * ```
   */
  public async getCloneHistory(threadId: string): Promise<StorageThreadType[]> {
    const history: StorageThreadType[] = [];
    let currentThreadId: string | null = threadId;

    while (currentThreadId) {
      const thread = await this.getThreadById({ threadId: currentThreadId });
      if (!thread) {
        break;
      }

      history.unshift(thread); // Add to beginning to maintain order from oldest to newest

      const cloneMetadata = this.getCloneMetadata(thread);
      currentThreadId = cloneMetadata?.sourceThreadId ?? null;
    }

    return history;
  }

  protected override getMessageHistoryReader() {
    return async (input: StorageListMessagesInput) => queryThreadMessages(await this.getMemoryStore(), input);
  }

  /**
   * Reads the messages a `recall` caller asked for by id, with the context around them.
   *
   * Storage resolves an include by message id, so it can name a message on any thread of the
   * resource. The caller is authorized for the recalled thread only, so whatever the semantic
   * recall scope, only messages on that thread or on its branch path are kept.
   */
  private async readCallerIncludedMessages(
    memoryStore: MemoryStorage,
    threadId: string,
    resourceId: string | undefined,
    include: NonNullable<StorageListMessagesInput['include']>,
  ): Promise<MastraDBMessage[]> {
    const { messages } = await queryThreadMessages(memoryStore, {
      threadId,
      resourceId,
      perPage: 0,
      include,
      includeTotal: false,
    });
    const segments = await this.resolveSemanticBranchSegments(memoryStore, threadId, undefined);
    const readable = new Set([threadId, ...(segments ?? []).map(segment => segment.thread.id)]);
    return messages.filter(message => !!message.threadId && readable.has(message.threadId));
  }

  /**
   * The branch path semantic recall must search, or undefined when the thread (or, for
   * resource scope, the resource) has no ready branch and plain recall applies.
   */
  private async resolveSemanticBranchSegments(
    memoryStore: MemoryStorage,
    threadId: string,
    resourceId: string | undefined,
  ): Promise<ThreadBranchSegment[] | undefined> {
    if (resourceId) {
      if (!(await resourceHasBranch(memoryStore, resourceId, 'ready'))) return undefined;
      const resolved = await resolveThreadBranchSegments(memoryStore, threadId);
      if (!resolved) {
        throw createThreadBranchError(
          'BRANCH_INVALID_REQUEST',
          'Semantic recall for a resource containing branches requires an existing threadId.',
        );
      }
      return resolved.segments;
    }
    const participation = await getThreadBranchParticipation(memoryStore, threadId);
    if (!participation.participant) return undefined;
    return (await resolveThreadBranchSegments(memoryStore, threadId))?.segments;
  }

  protected override getSemanticRecallMessageRetriever(semanticRecall: MemoryConfigInternal['semanticRecall']) {
    if (!semanticRecall) return undefined;

    const resourceScope =
      semanticRecall === true || (typeof semanticRecall === 'object' && semanticRecall.scope !== 'thread');
    return async ({ query, threadId, resourceId }: { query: string; threadId: string; resourceId?: string }) => {
      // Without a branch on the recall path the processor's own search applies unchanged.
      const memoryStore = await this.getMemoryStore();
      const segments = await this.resolveSemanticBranchSegments(
        memoryStore,
        threadId,
        resourceScope ? resourceId : undefined,
      );
      if (!segments) return undefined;
      // Like the processor's own search, a resource-scoped config with no resource searches the thread.
      const configured = typeof semanticRecall === 'object' ? semanticRecall : undefined;
      const effectiveSemanticRecall: MemoryConfigInternal['semanticRecall'] =
        resourceScope && !resourceId
          ? {
              ...configured,
              topK: configured?.topK ?? DEFAULT_TOP_K,
              messageRange: configured?.messageRange ?? DEFAULT_MESSAGE_RANGE,
              scope: 'thread',
            }
          : semanticRecall;
      const result = await this.recall({
        threadId,
        ...(resourceId ? { resourceId } : {}),
        vectorSearchString: query,
        threadConfig: {
          lastMessages: false,
          semanticRecall: effectiveSemanticRecall,
        },
      });
      return result.messages;
    };
  }

  /**
   * Get input processors for this memory instance.
   * Extends the base implementation to add ObservationalMemory processor when configured.
   *
   * @param configuredProcessors - Processors already configured by the user (for deduplication)
   * @param context - Request context for runtime configuration
   * @returns Array of input processors configured for this memory instance
   */
  async getInputProcessors(
    configuredProcessors: InputProcessorOrWorkflow[] = [],
    context?: RequestContext,
  ): Promise<InputProcessor[]> {
    // Get base processors from parent class
    const processors = await super.getInputProcessors(configuredProcessors, context);

    // Older cores build the WorkingMemory processor with their own instruction text, so swap in one that
    // renders through this instance. A WorkingMemory processor the user configured is left alone.
    if (!coreRendersWorkingMemoryInstructionThroughMemory()) {
      const index = processors.findIndex(p => p.id === 'working-memory' && !configuredProcessors.includes(p));
      if (index !== -1) {
        processors[index] = await this.createWorkingMemoryInstructionCompatProcessor(context);
      }
    }

    const om = await this.createOMProcessor(configuredProcessors, context);
    if (om) {
      processors.push(om);
    }

    const wm = await this.createWorkingMemoryStateProcessor(configuredProcessors, context);
    if (wm) {
      processors.push(wm);
    }

    return processors;
  }

  /**
   * Extends the base implementation to add ObservationalMemory as an output processor.
   * OM needs processOutputResult to save messages at the end of the agent turn,
   * even when the observation threshold was never reached during the loop.
   */
  async getOutputProcessors(
    configuredProcessors: OutputProcessorOrWorkflow[] = [],
    context?: RequestContext,
  ): Promise<OutputProcessor[]> {
    const processors = await super.getOutputProcessors(configuredProcessors, context);

    const om = await this.createOMProcessor(configuredProcessors, context);
    if (om) {
      processors.push(om as unknown as OutputProcessor);
    }

    return processors;
  }

  /**
   * Extends the base implementation to add ObservationalMemory as an error processor.
   * OM uses processAPIError to observe pending messages and retry when the provider
   * rejects a request for exceeding the model's context window.
   */
  async getErrorProcessors(
    configuredProcessors: ErrorProcessorOrWorkflow[] = [],
    context?: RequestContext,
  ): Promise<ErrorProcessor[]> {
    const processors = await super.getErrorProcessors(configuredProcessors, context);

    // The error phase only calls `processAPIError`, which the runner skips for workflows,
    // so an OM step inside an error workflow cannot stand in for Memory's OM here.
    // On an unsupported store the input and output phases already refuse the run, unless explicit
    // processors replace the config one there; the error phase then has no processor to fall back on.
    const om = await this.createOMProcessor(
      configuredProcessors.filter(p => !isProcessorWorkflow(p)),
      context,
      { skipUnsupportedStore: true },
    );
    if (om) {
      processors.push(om as unknown as ErrorProcessor);
    }

    return processors;
  }

  /**
   * Creates an ObservationalMemory processor wrapping the shared engine.
   * Returns null if OM is not configured or already present in the user's configured processors.
   * Throws when the memory store does not support observational memory, or returns null with `skipUnsupportedStore`.
   */
  private async createOMProcessor(
    configuredProcessors: (InputProcessorOrWorkflow | OutputProcessorOrWorkflow | ErrorProcessorOrWorkflow)[] = [],
    context?: RequestContext,
    { skipUnsupportedStore = false }: { skipUnsupportedStore?: boolean } = {},
  ): Promise<InputProcessor | null> {
    // The user's OM processor wins wherever they placed it, including inside a processor workflow.
    if (hasConfiguredProcessorId(configuredProcessors, 'observational-memory')) return null;

    // Note: attachment is intentionally permissive — `MastraMemory` may not be
    // populated in the request context at discovery time (or at all, for direct
    // `getInputProcessors()` calls). Ephemeral invocations without a thread
    // (e.g. workflow agent steps) are handled at runtime: the processor no-ops
    // when `getThreadContext` resolves no thread.
    const runtimeMemory = context?.get('MastraMemory') as { memoryConfig?: RuntimeMemoryConfig } | undefined;
    const runtimeObservationalMemory = normalizeObservationalMemoryConfig(
      runtimeMemory?.memoryConfig?.observationalMemory,
    );
    // A disabled override normalizes to undefined, but must not restore instance defaults.
    const threadConfig =
      runtimeMemory?.memoryConfig?.observationalMemory !== undefined
        ? this.getMergedThreadConfig({
            ...runtimeMemory?.memoryConfig,
            observationalMemory: runtimeObservationalMemory ?? false,
          } as MemoryConfigInternal)
        : this.threadConfig;

    const effectiveConfig = normalizeObservationalMemoryConfig(threadConfig.observationalMemory);
    if (!effectiveConfig) return null;

    const engine = await this.getOMEngineForProcessor();
    if (!engine) return null;

    // Refuse to build a processor that could never observe, so the agent run fails before the model is called.
    const omStorage = engine.getStorage();
    if (!omStorage.supportsObservationalMemory) {
      if (skipUnsupportedStore) return null;
      throw observationalMemoryNotSupportedError(omStorage.constructor.name);
    }

    const { ObservationalMemoryProcessor } = await import('./processors/observational-memory');
    return new ObservationalMemoryProcessor(engine, this, {
      temporalMarkers: effectiveConfig.temporalMarkers,
    });
  }

  /**
   * Builds the WorkingMemory input processor for cores without an instruction provider, from the same
   * config core's `MastraMemory.getInputProcessors()` uses for the processor it replaces.
   */
  private async createWorkingMemoryInstructionCompatProcessor(
    context?: RequestContext,
  ): Promise<WorkingMemoryInstructionCompat> {
    const runtimeMemory = context?.get('MastraMemory') as { memoryConfig?: MemoryConfigInternal } | undefined;
    const effectiveConfig = runtimeMemory?.memoryConfig
      ? this.getMergedThreadConfig(runtimeMemory.memoryConfig)
      : this.threadConfig;
    const workingMemory = typeof effectiveConfig.workingMemory === 'object' ? effectiveConfig.workingMemory : undefined;

    return new WorkingMemoryInstructionCompat({
      storage: await this.getMemoryStore(),
      template: workingMemory?.template ? { format: 'markdown', content: workingMemory.template } : undefined,
      scope: workingMemory?.scope,
      useVNext: workingMemory !== undefined && 'version' in workingMemory && workingMemory.version === 'vnext',
      readOnly: effectiveConfig.readOnly,
      agentManaged: workingMemory?.agentManaged,
      defaultTemplate: DEFAULT_WORKING_MEMORY_TEMPLATE,
      getWorkingMemoryTemplate: args => this.getWorkingMemoryTemplate(args),
      renderInstruction: args =>
        this.getWorkingMemoryInstruction(args) ?? this.renderBuiltInWorkingMemoryInstruction(args),
    });
  }

  /**
   * Creates a WorkingMemoryStateProcessor when working memory is enabled and the
   * `useStateSignals` opt-in is set. Returns null otherwise or if the processor
   * is already present in the user's configured processors.
   */
  private async createWorkingMemoryStateProcessor(
    configuredProcessors: InputProcessorOrWorkflow[] = [],
    context?: RequestContext,
  ): Promise<InputProcessor | null> {
    // Note: attachment is intentionally permissive — `MastraMemory` may not be
    // populated in the request context at discovery time (or at all, for direct
    // `getInputProcessors()` calls). Ephemeral invocations without a thread
    // (e.g. workflow agent steps) are handled at runtime: the processor runner
    // skips `computeStateSignal` when no thread/resource resolves.
    const runtimeMemory = context?.get('MastraMemory') as { memoryConfig?: MemoryConfigInternal } | undefined;
    const mergedConfig = this.getMergedThreadConfig(runtimeMemory?.memoryConfig);
    this.assertWorkingMemoryStateSignalsCompatibility(mergedConfig);
    if (!mergedConfig.workingMemory?.enabled) return null;
    if (!mergedConfig.workingMemory?.useStateSignals) return null;

    const { WORKING_MEMORY_STATE_PROCESSOR_ID, WorkingMemoryStateProcessor } =
      await import('./processors/working-memory-state');
    const alreadyConfigured = configuredProcessors.some(
      p => !('workflow' in p) && p.id === WORKING_MEMORY_STATE_PROCESSOR_ID,
    );
    if (alreadyConfigured) return null;

    return new WorkingMemoryStateProcessor(this, runtimeMemory?.memoryConfig);
  }
}

// Re-export memory processors from @mastra/core for backward compatibility
export { SemanticRecall, WorkingMemory, MessageHistory } from '@mastra/core/processors';

// Re-export clone-related types for convenience
export type { StorageCloneThreadInput, StorageCloneThreadOutput, ThreadCloneMetadata } from '@mastra/core/storage';

// Observational Memory utilities
export { getObservationsAsOf } from './processors/observational-memory';

// Working memory state-signal processor (opt-in via workingMemory.useStateSignals)
export {
  WorkingMemoryStateProcessor,
  WORKING_MEMORY_STATE_ID,
  WORKING_MEMORY_STATE_PROCESSOR_ID,
} from './processors/working-memory-state';
