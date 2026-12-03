/**
 * Shared rules for observational memory lifecycle writes. Every storage adapter applies
 * these inside its own atomic section (lock, transaction, or conditional update), so the
 * decisions are identical across adapters.
 */

/**
 * Observational memory columns that lifecycle writes depend on. Storage adapters merge these
 * into the table schema they get from `@mastra/core`, so the columns exist even when the
 * installed core predates them.
 */
export const OBSERVATIONAL_MEMORY_LIFECYCLE_COLUMNS = {
  // id of the next generation once this one is retired; null while live
  supersededBy: { type: 'text', nullable: true },
} as const;

/** `schema` plus {@link OBSERVATIONAL_MEMORY_LIFECYCLE_COLUMNS}; `undefined` when `schema` is. */
export function withObservationalMemoryLifecycleColumns<T extends object>(
  schema: T | undefined,
): (T & typeof OBSERVATIONAL_MEMORY_LIFECYCLE_COLUMNS) | undefined {
  return schema ? { ...schema, ...OBSERVATIONAL_MEMORY_LIFECYCLE_COLUMNS } : undefined;
}

/**
 * Result of `commitActiveObservations`.
 */
export interface UpdateActiveObservationsResult {
  /** Whether the observations were written. */
  applied: boolean;
  /**
   * Why nothing was written: `retired` — the target record was superseded by a newer
   * generation; `conflict` — `expectedActiveObservations` no longer matches the stored text.
   */
  reason?: 'retired' | 'conflict';
}

/**
 * Result of `appendBufferedObservations`.
 *
 * The append targets the head generation: when `input.id` was superseded, the chunk is
 * appended to the current head instead. The append is skipped (`persisted: false`) when the
 * head already holds a chunk with the same `cycleId`, or when the chunk is wholly covered by
 * the head's cursor. Chunks carry `lastObservedAt = max message time + 1ms`, so a chunk is
 * wholly covered iff `head.lastObservedAt >= chunk.lastObservedAt - 1ms`.
 */
export interface UpdateBufferedObservationsResult {
  /** Whether the chunk was stored. */
  persisted: boolean;
  /** The record the chunk was written to (or would have been written to). */
  recordId: string;
}

/** The fields of an observational memory record that decide head order. */
export interface ObservationalMemoryHeadOrderFields {
  generationCount: number;
  createdAt: Date | string;
  id: string;
}

/**
 * Canonical head order: `generationCount DESC, createdAt ASC, id ASC`.
 * Returns a negative number when `a` sorts before `b` (i.e. `a` is the better head candidate).
 */
export function compareObservationalMemoryHeadOrder(
  a: ObservationalMemoryHeadOrderFields,
  b: ObservationalMemoryHeadOrderFields,
): number {
  if (a.generationCount !== b.generationCount) return b.generationCount - a.generationCount;
  const at = new Date(a.createdAt).getTime();
  const bt = new Date(b.createdAt).getTime();
  if (at !== bt) return at - bt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

/**
 * A buffered chunk stores `lastObservedAt = max message time + 1ms`. It is wholly covered
 * (every message it observed is already at or before the cursor) iff
 * `cursor >= chunk.lastObservedAt - 1ms`.
 */
export function isBufferedChunkCoveredByCursor(
  chunkLastObservedAt: Date | string,
  cursor: Date | string | null | undefined,
): boolean {
  if (!cursor) return false;
  return new Date(cursor).getTime() >= new Date(chunkLastObservedAt).getTime() - 1;
}

/** The later of two cursors; `undefined` only when both are absent. */
export function maxObservationCursor(
  a: Date | string | null | undefined,
  b: Date | string | null | undefined,
): Date | undefined {
  if (!a) return b ? new Date(b) : undefined;
  if (!b) return new Date(a);
  return new Date(Math.max(new Date(a).getTime(), new Date(b).getTime()));
}

export interface ReflectionTextPlan {
  /** `equal`: stored text equals the snapshot. `append`: observations were appended after the snapshot. */
  mode: 'equal' | 'append';
  observations: string;
  tokenCount: number;
}

/**
 * Decide the new generation's text when a reflection built from `snapshot` commits against
 * the stored record.
 *
 * - Stored text equals the snapshot: the reflection replaces it.
 * - Stored text extends the snapshot (activation only appends): the appended tail is kept
 *   after the reflection, and its tokens are added.
 * - Anything else (a non-append rewrite): `null` — the reflection must not be applied.
 */
export function planReflectionGenerationText(input: {
  storedObservations: string;
  storedObservationTokenCount: number;
  snapshotObservations: string;
  snapshotObservationTokenCount: number;
  reflection: string;
  tokenCount: number;
}): ReflectionTextPlan | null {
  const stored = input.storedObservations ?? '';
  const snapshot = input.snapshotObservations ?? '';
  if (stored === snapshot) {
    return { mode: 'equal', observations: input.reflection, tokenCount: input.tokenCount };
  }
  if (!stored.startsWith(snapshot)) return null;
  const tail = stored.slice(snapshot.length).trimStart();
  if (!tail.trim()) {
    return { mode: 'equal', observations: input.reflection, tokenCount: input.tokenCount };
  }
  return {
    mode: 'append',
    observations: input.reflection ? `${input.reflection}\n\n${tail}` : tail,
    tokenCount:
      input.tokenCount +
      Math.max(0, (input.storedObservationTokenCount ?? 0) - (input.snapshotObservationTokenCount ?? 0)),
  };
}

/**
 * Backs `updateActiveObservations` in adapters that implement `commitActiveObservations`.
 * Callers of `updateActiveObservations` (which resolves `void`) can't see a commit result, so a
 * write that was not applied throws instead of resolving as if it had committed.
 */
export function assertActiveObservationsApplied(result: UpdateActiveObservationsResult, id: string): void {
  if (result.applied) return;
  throw new Error(
    result.reason === 'retired'
      ? `Observational memory record ${id} was superseded by a newer generation; observations were not written`
      : `Observational memory record ${id} changed since the observations were composed; observations were not written`,
  );
}

/**
 * Whether the stored text can still accept a reflection built from `snapshot`
 * (equal, or only appended to since).
 */
export function isAppendOnlySince(storedObservations: string, snapshotObservations: string): boolean {
  const stored = storedObservations ?? '';
  const snapshot = snapshotObservations ?? '';
  return stored === snapshot || stored.startsWith(snapshot);
}

/** The buffered-reflection fields a `swapBufferedReflectionToActive` caller read, and the stored ones. */
export interface BufferedReflectionState {
  bufferedReflection?: string | null;
  reflectedObservationLineCount?: number | null;
}

/**
 * Whether a buffered reflection of the first `reflectedObservationLineCount` lines should replace
 * the stored one. Every buffered reflection summarizes the observations from line 0, so it lands
 * only when nothing is buffered or the stored one covers fewer lines: the first writer for a slice
 * wins, and a summary of a longer prefix supersedes a shorter one. (#32378)
 */
export function shouldReplaceBufferedReflection(
  stored: BufferedReflectionState,
  reflectedObservationLineCount: number,
): boolean {
  if (!stored.bufferedReflection) return true;
  if (stored.reflectedObservationLineCount === undefined || stored.reflectedObservationLineCount === null) return true;
  return stored.reflectedObservationLineCount < reflectedObservationLineCount;
}

/**
 * Whether the stored buffered reflection and reflected line count are still the ones in
 * `snapshot`, so a buffered-reflection swap activates exactly the buffer the caller read.
 *
 * Another writer can replace the buffer with a reflection of more lines (and a larger line count)
 * after the caller's read, so the caller's snapshot no longer describes what is stored.
 * A snapshot without a buffered reflection (callers that never read one) is not checked.
 */
export function isBufferedReflectionUnchangedSince(
  stored: BufferedReflectionState,
  snapshot: BufferedReflectionState,
): boolean {
  if (snapshot.bufferedReflection === undefined || snapshot.bufferedReflection === null) return true;
  if ((stored.bufferedReflection ?? '') !== snapshot.bufferedReflection) return false;
  if (snapshot.reflectedObservationLineCount === undefined || snapshot.reflectedObservationLineCount === null) {
    return true;
  }
  return (stored.reflectedObservationLineCount ?? 0) === snapshot.reflectedObservationLineCount;
}

/**
 * The generation a buffered-reflection swap just created, marked with
 * `bufferedReflectionVerified: true` when the swap checked the caller's buffered reflection with
 * `isBufferedReflectionUnchangedSince` in the same atomic step. A snapshot without a buffered
 * reflection was not checked, so its successor is returned unmarked. Always returns a new object,
 * so a store's own record is never handed out or mutated.
 */
export function withBufferedReflectionVerified<T extends object>(
  successor: T,
  snapshot: BufferedReflectionState,
): T & { bufferedReflectionVerified?: true } {
  if (snapshot.bufferedReflection === undefined || snapshot.bufferedReflection === null) return { ...successor };
  return { ...successor, bufferedReflectionVerified: true };
}
