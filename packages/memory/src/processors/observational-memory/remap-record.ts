import type { BufferedObservationChunk, ObservationalMemoryRecord } from '@mastra/core/storage';
import type xxhash from 'xxhash-wasm';

import { remapDurableObservedMessageIds } from './message-utils';

/**
 * Copy an Observational Memory record onto another thread or resource. The record's message id
 * lists are mapped through `messageIdMap`; ids missing from it are dropped. Message ids inside
 * observation text are kept as they are. Pass `sourceThreadId`, `clonedThreadId` and `hasher` to
 * rewrite obscured thread tags in a resource-scoped record. The copy keeps the source's `id`,
 * `createdAt`, `updatedAt` and `supersededBy`: set them before inserting it.
 *
 * Exported for Mastra's own integrations, with `cloneThread`'s id-map behavior; not a stable
 * public contract.
 * @internal
 */
export function remapObservationalMemoryRecord(
  record: ObservationalMemoryRecord,
  opts: {
    newThreadId: string | null;
    newResourceId: string;
    messageIdMap: Record<string, string>;
    sourceThreadId?: string;
    clonedThreadId?: string;
    hasher?: Awaited<ReturnType<typeof xxhash>>;
  },
): ObservationalMemoryRecord {
  const { newThreadId, newResourceId, messageIdMap, sourceThreadId, clonedThreadId, hasher } = opts;
  const cloned: ObservationalMemoryRecord = structuredClone(record);

  cloned.threadId = newThreadId;
  cloned.resourceId = newResourceId;

  // Remap observedMessageIds — drop any IDs not present in the clone's message set
  if (Array.isArray(cloned.observedMessageIds)) {
    cloned.observedMessageIds = cloned.observedMessageIds
      .map(id => messageIdMap[id])
      .filter((id): id is string => Boolean(id));
  } else {
    cloned.observedMessageIds = undefined;
  }
  remapDurableObservedMessageIds(cloned, messageIdMap);

  // Remap deprecated bufferedMessageIds
  if (Array.isArray(cloned.bufferedMessageIds)) {
    cloned.bufferedMessageIds = cloned.bufferedMessageIds
      .map(id => messageIdMap[id])
      .filter((id): id is string => Boolean(id));
  } else {
    cloned.bufferedMessageIds = undefined;
  }

  // Remap bufferedObservationChunks
  if (Array.isArray(cloned.bufferedObservationChunks)) {
    cloned.bufferedObservationChunks = cloned.bufferedObservationChunks.map(
      (chunk: BufferedObservationChunk): BufferedObservationChunk => ({
        ...chunk,
        messageIds: Array.isArray(chunk.messageIds)
          ? chunk.messageIds.map((id: string) => messageIdMap[id]).filter((id): id is string => Boolean(id))
          : [],
      }),
    );
  } else {
    cloned.bufferedObservationChunks = undefined;
  }

  // For resource-scoped OM cloned to a new resource, remap thread tags in text fields
  if (sourceThreadId && clonedThreadId && hasher) {
    const sourceObscured = hasher.h32ToString(sourceThreadId);
    const clonedObscured = hasher.h32ToString(clonedThreadId);

    if (sourceObscured !== clonedObscured) {
      const replaceThreadTags = (text: string | undefined): string | undefined => {
        if (!text) return text;
        return text.replaceAll(`<thread id="${sourceObscured}">`, `<thread id="${clonedObscured}">`);
      };

      cloned.activeObservations = replaceThreadTags(cloned.activeObservations) ?? '';
      cloned.bufferedReflection = replaceThreadTags(cloned.bufferedReflection);

      if (cloned.bufferedObservationChunks) {
        cloned.bufferedObservationChunks = cloned.bufferedObservationChunks.map(
          (chunk: BufferedObservationChunk): BufferedObservationChunk => ({
            ...chunk,
            observations: replaceThreadTags(chunk.observations) ?? chunk.observations,
          }),
        );
      }
    }
  }

  // Reset transient state flags
  cloned.isObserving = false;
  cloned.isReflecting = false;
  cloned.isBufferingObservation = false;
  cloned.isBufferingReflection = false;

  return cloned;
}
