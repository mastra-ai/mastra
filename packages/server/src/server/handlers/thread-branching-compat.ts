/**
 * Thread-branching helpers copied from @mastra/core instead of imported from it.
 *
 * @mastra/server's peer range admits @mastra/core versions that predate thread branching and have no
 * `@mastra/core/memory/internal` subpath. Importing these values from core would crash the server
 * during ESM instantiation on those versions. With the copies the server loads on any core in range:
 * branch routes report BRANCHING_UNSUPPORTED (memory without `supportsThreadBranching`), and ordinary
 * reads and writes take the same fallbacks core uses for memory without the branching hooks.
 *
 * Keep in sync with packages/core/src/memory/branching.ts and packages/core/src/memory/internal.ts
 * until the peer range can be tightened.
 */
import type { MastraDBMessage } from '@mastra/core/agent';
import { ErrorCategory, ErrorDomain, MastraError } from '@mastra/core/error';
import type { MastraMemory, MemoryConfig, StorageThreadType } from '@mastra/core/memory';
import type { ObservabilityContext } from '@mastra/core/observability';
import type { StorageListThreadsInput, StorageListThreadsOutput } from '@mastra/core/storage';

// Type copies: the published declarations must not reference branch types that older @mastra/core
// versions lack, or they would resolve to `any` and drop type checking.

export type ThreadBranchErrorCode =
  | 'BRANCHING_UNSUPPORTED'
  | 'BRANCH_INVALID_REQUEST'
  | 'BRANCH_NOT_FOUND'
  | 'BRANCH_LINEAGE_CORRUPT'
  | 'BRANCH_MUTATION_CONFLICT';

export type BranchThreadInput = {
  threadId: string;
  branchPointMessageId: string;
  title?: string;
  metadata?: Record<string, unknown>;
};

export type PublicThreadBranchMetadata = {
  parentThreadId: string;
  branchPointMessageId: string;
  branchPointCreatedAt: Date;
  branchCreatedAt: Date;
};

export type BranchThreadOutput = {
  copiedMessageIds?: Record<string, string>;
  thread: StorageThreadType;
  branch: PublicThreadBranchMetadata;
};

export type ThreadBranchHistoryOutput = {
  history: Array<{
    thread: StorageThreadType;
    branch: PublicThreadBranchMetadata | null;
  }>;
};

export type GeneratedMessagePersistenceInput = {
  messages: MastraDBMessage[];
  memoryConfig?: MemoryConfig;
  observabilityContext?: Partial<ObservabilityContext>;
  /** @internal See `MastraMemory.saveMessages`. */
  embeddedMessages?: Map<string, string>;
  /** @internal Thread to create atomically with validated message persistence when absent. */
  thread?: StorageThreadType;
  /** @internal Reject when `thread` already exists instead of persisting into it. */
  requireThreadCreation?: boolean;
  /** @internal Store the messages without writing semantic recall vectors; the SemanticRecall processor writes them. */
  skipVectors?: boolean;
  /** @internal Message-list timestamps record run order; server defaults must append. */
  generatedTimestampSource?: 'message-list' | 'server';
};

export type InternalThreadBranchState = {
  state: 'absent' | 'ordinary' | 'pending' | 'ready';
  hasReadyDescendants: boolean;
};

export type InternalThreadBranchAuthorizationCandidate = {
  id: string;
  resourceId?: string;
};

export const MASTRA_THREAD_BRANCH_METADATA_KEY = '__mastra_thread_branch';
export const MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY = '__mastra_thread_branch_parent';
export const MASTRA_THREAD_BRANCH_STATE_METADATA_KEY = '__mastra_thread_branch_state';
export const MASTRA_THREAD_BRANCH_METADATA_KEYS = [
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
] as const;
const MASTRA_MEMORY_TOKEN_LIMITER_METADATA_KEY = 'memoryTokenLimiter';

export function createThreadBranchError(code: ThreadBranchErrorCode, text: string): MastraError {
  return new MastraError({
    id: code,
    domain: ErrorDomain.MASTRA_MEMORY,
    category: ErrorCategory.USER,
    text,
  });
}

/**
 * Rejects Mastra-owned keys in caller-supplied thread metadata. Pass the thread's stored metadata as
 * `stored` on an update: a reserved key whose value equals the stored one is then accepted, so a
 * caller can write back metadata it read. Adding or changing a reserved key is always rejected.
 */
export function assertNoReservedThreadBranchMetadata(
  metadata?: Record<string, unknown>,
  stored?: Record<string, unknown> | null,
): void {
  if (!metadata) return;

  const reservedKey = [...MASTRA_THREAD_BRANCH_METADATA_KEYS, MASTRA_MEMORY_TOKEN_LIMITER_METADATA_KEY].find(
    key =>
      Object.prototype.hasOwnProperty.call(metadata, key) &&
      !(stored && Object.prototype.hasOwnProperty.call(stored, key) && isSameMetadataValue(metadata[key], stored[key])),
  );
  if (reservedKey) {
    throw createThreadBranchError(
      'BRANCH_MUTATION_CONFLICT',
      `Thread metadata key "${reservedKey}" is reserved for Mastra-managed memory state.`,
    );
  }
}

/** Compares metadata values as JSON would store them, ignoring object key order. */
function isSameMetadataValue(left: unknown, right: unknown): boolean {
  const a = left instanceof Date ? left.toISOString() : left;
  const b = right instanceof Date ? right.toISOString() : right;
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return (
      Array.isArray(a) &&
      Array.isArray(b) &&
      a.length === b.length &&
      a.every((value, index) => isSameMetadataValue(value, b[index]))
    );
  }
  const aRecord = a as Record<string, unknown>;
  const bRecord = b as Record<string, unknown>;
  const aKeys = Object.keys(aRecord).filter(key => aRecord[key] !== undefined);
  const bKeys = Object.keys(bRecord).filter(key => bRecord[key] !== undefined);
  return aKeys.length === bKeys.length && aKeys.every(key => isSameMetadataValue(aRecord[key], bRecord[key]));
}

const GENERATED_MESSAGE_PERSISTENCE_HOOK = '__mastraPersistGeneratedMessages';
const GENERATED_BRANCH_PERSISTENCE_HOOK = '__mastraBranchThreadWithGeneratedId';
const THREAD_BRANCH_STATE_HOOK = '__mastraInspectThreadBranchState';
const THREAD_BRANCH_AUTHORIZATION_CANDIDATES_HOOK = '__mastraGetThreadBranchAuthorizationCandidates';
const LIST_THREADS_WITH_BRANCH_STATE_HOOK = '__mastraListThreadsWithBranchState';

function getHook(memory: MastraMemory, name: string): unknown {
  return (memory as unknown as Record<string, unknown>)[name];
}

function assertGeneratedMessageIds(input: GeneratedMessagePersistenceInput, generatedMessageIds: readonly string[]) {
  const inputIds = input.messages.map(message => message.id);
  if (inputIds.some(id => !id) || new Set(inputIds).size !== inputIds.length) {
    throw new Error('Generated message persistence requires every input message ID to be present exactly once.');
  }
  if (new Set(generatedMessageIds).size !== generatedMessageIds.length) {
    throw new Error('Generated message persistence received duplicate generated message IDs.');
  }
  const inputIdSet = new Set(inputIds);
  if (generatedMessageIds.some(id => !inputIdSet.has(id))) {
    throw new Error('Generated message persistence received an unknown generated message ID.');
  }
}

export async function persistGeneratedMessages(
  memory: MastraMemory,
  input: GeneratedMessagePersistenceInput,
  generatedMessageIds: readonly string[],
): Promise<{ messages: MastraDBMessage[]; usage?: { tokens: number } }> {
  if (generatedMessageIds.length > 0) assertGeneratedMessageIds(input, generatedMessageIds);
  const hook = generatedMessageIds.length > 0 ? getHook(memory, GENERATED_MESSAGE_PERSISTENCE_HOOK) : undefined;
  if (typeof hook !== 'function') {
    const {
      thread: _thread,
      requireThreadCreation: _requireThreadCreation,
      skipVectors: _skipVectors,
      generatedTimestampSource: _generatedTimestampSource,
      ...saveInput
    } = input;
    return memory.saveMessages(saveInput);
  }
  return (
    hook as (
      input: GeneratedMessagePersistenceInput,
      generatedMessageIds: readonly string[],
    ) => ReturnType<MastraMemory['saveMessages']>
  ).call(memory, input, generatedMessageIds);
}

export async function persistMessagesWithThreadCreation(
  memory: MastraMemory,
  input: GeneratedMessagePersistenceInput,
  generatedMessageIds: readonly string[],
): Promise<{ messages: MastraDBMessage[]; usage?: { tokens: number } }> {
  if (!input.thread) return persistGeneratedMessages(memory, input, generatedMessageIds);
  if (generatedMessageIds.length > 0) assertGeneratedMessageIds(input, generatedMessageIds);
  const hook = getHook(memory, GENERATED_MESSAGE_PERSISTENCE_HOOK);
  if (typeof hook !== 'function') {
    const {
      thread: _thread,
      requireThreadCreation: _requireThreadCreation,
      skipVectors: _skipVectors,
      generatedTimestampSource: _generatedTimestampSource,
      ...saveInput
    } = input;
    return memory.saveMessages(saveInput);
  }
  return (
    hook as (
      input: GeneratedMessagePersistenceInput,
      generatedMessageIds: readonly string[],
    ) => ReturnType<MastraMemory['saveMessages']>
  ).call(memory, input, generatedMessageIds);
}

export async function getThreadBranchAuthorizationCandidates(
  memory: MastraMemory,
  threadId: string,
  direction: 'ancestors' | 'children' | 'descendants',
): Promise<InternalThreadBranchAuthorizationCandidate[]> {
  const hook = getHook(memory, THREAD_BRANCH_AUTHORIZATION_CANDIDATES_HOOK);
  if (typeof hook !== 'function') {
    if (memory.supportsThreadBranching) {
      throw createThreadBranchError(
        'BRANCHING_UNSUPPORTED',
        'The configured memory does not support pre-validation branch authorization.',
      );
    }
    const thread = await memory.getThreadById({ threadId });
    return thread ? [{ id: thread.id, resourceId: thread.resourceId }] : [];
  }
  return (
    hook as (
      threadId: string,
      direction: 'ancestors' | 'children' | 'descendants',
    ) => Promise<InternalThreadBranchAuthorizationCandidate[]>
  ).call(memory, threadId, direction);
}

/**
 * Lists threads and reports which of them carry branch lineage. `branchedThreadIds` is undefined when the
 * memory cannot tell (no hook, as on older versions); callers must then treat every thread as branched.
 */
export async function listThreadsWithBranchState(
  memory: MastraMemory,
  args: StorageListThreadsInput,
): Promise<StorageListThreadsOutput & { branchedThreadIds?: string[] }> {
  const hook = getHook(memory, LIST_THREADS_WITH_BRANCH_STATE_HOOK);
  if (typeof hook !== 'function') {
    return memory.listThreads(args);
  }
  return (
    hook as (args: StorageListThreadsInput) => Promise<StorageListThreadsOutput & { branchedThreadIds?: string[] }>
  ).call(memory, args);
}

export async function inspectThreadBranchState(
  memory: MastraMemory,
  threadId: string,
): Promise<InternalThreadBranchState> {
  const hook = getHook(memory, THREAD_BRANCH_STATE_HOOK);
  if (typeof hook !== 'function') {
    const thread = await memory.getThreadById({ threadId });
    return { state: thread ? 'ordinary' : 'absent', hasReadyDescendants: false };
  }
  return (hook as (threadId: string) => Promise<InternalThreadBranchState>).call(memory, threadId);
}

export async function branchThreadWithGeneratedId(
  memory: MastraMemory,
  input: BranchThreadInput & { generatedThreadId: string },
): Promise<BranchThreadOutput> {
  const hook = getHook(memory, GENERATED_BRANCH_PERSISTENCE_HOOK);
  if (typeof hook !== 'function') {
    throw new Error('The configured memory does not support transport-authorized branch creation.');
  }
  return (hook as (input: BranchThreadInput & { generatedThreadId: string }) => Promise<BranchThreadOutput>).call(
    memory,
    input,
  );
}
