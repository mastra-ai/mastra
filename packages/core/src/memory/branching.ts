import { ErrorCategory, ErrorDomain, MastraError } from '../error';

export type {
  BranchThreadInput,
  BranchThreadOutput,
  GetThreadBranchInput,
  InternalThreadBranchMetadata,
  ListThreadBranchesInput,
  ListThreadBranchesOutput,
  PublicThreadBranchMetadata,
  ThreadBranchHistoryOutput,
} from '../storage/types';

// Compatibility note: @mastra/memory and @mastra/server keep copies of these values in
// packages/memory/src/branching/core-compat.ts and
// packages/server/src/server/handlers/thread-branching-compat.ts so they load on older @mastra/core
// versions. Keep all three in sync.
/** @internal Framework-owned thread metadata key used for shared-history lineage. */
export const MASTRA_THREAD_BRANCH_METADATA_KEY = '__mastra_thread_branch';
/**
 * @internal Top-level copies of a branch's parent thread ID and state, so storage can find a
 * thread's branches with a `listThreads` metadata filter instead of loading every thread.
 */
export const MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY = '__mastra_thread_branch_parent';
/** @internal See {@link MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY}. */
export const MASTRA_THREAD_BRANCH_STATE_METADATA_KEY = '__mastra_thread_branch_state';
/** @internal Every thread metadata key Mastra owns for shared-history lineage. */
export const MASTRA_THREAD_BRANCH_METADATA_KEYS = [
  MASTRA_THREAD_BRANCH_METADATA_KEY,
  MASTRA_THREAD_BRANCH_PARENT_METADATA_KEY,
  MASTRA_THREAD_BRANCH_STATE_METADATA_KEY,
] as const;
const MASTRA_MEMORY_TOKEN_LIMITER_METADATA_KEY = 'memoryTokenLimiter';

export type ThreadBranchErrorCode =
  | 'BRANCHING_UNSUPPORTED'
  | 'BRANCH_INVALID_REQUEST'
  | 'BRANCH_NOT_FOUND'
  | 'BRANCH_LINEAGE_CORRUPT'
  | 'BRANCH_MUTATION_CONFLICT';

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
