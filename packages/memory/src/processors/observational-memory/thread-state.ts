import type { MastraDBMessage } from '@mastra/core/agent';
import type { ThreadOMMetadata } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';

import { compareMessageTuples, listChildThreads, parseThreadBranchMetadata } from '../../branching/lineage';

const MESSAGES_PER_PAGE = 100;

function isObservationalMemoryPart(part: { type?: string } | undefined): boolean {
  return !!part?.type?.startsWith('data-om-');
}

/**
 * Remove what marks a thread's messages as observed outside its record: the `data-om-*` parts in
 * stored messages and the position in the `mastra.om` thread metadata. Both make later turns drop
 * those messages, so they must not outlive the observations that cover them.
 *
 * Values extracted from the observations (title, current task, custom values) stay on the thread
 * unless `extractedValues` is set.
 */
export async function removeThreadObservationState(
  storage: MemoryStorage,
  threadId: string,
  { extractedValues = false }: { extractedValues?: boolean } = {},
): Promise<void> {
  await storage.updateThreadMetadata({
    id: threadId,
    update: thread => {
      const { om, ...rest } = (thread.metadata?.mastra ?? {}) as Record<string, unknown>;
      if (!om) return undefined;
      if (extractedValues) return { ...thread.metadata, mastra: rest };
      const {
        lastObservedAt: _at,
        lastObservedMessageCursor: _cursor,
        pendingCalls: _calls,
        ...values
      } = om as ThreadOMMetadata & { pendingCalls?: unknown };
      return { ...thread.metadata, mastra: { ...rest, om: values } };
    },
  });

  // Deleted after the last page, so the pages don't shift while they are read.
  const markerOnly: MastraDBMessage[] = [];
  for (let page = 0; ; page++) {
    const { messages, hasMore } = await storage.listMessages({
      threadId,
      page,
      perPage: MESSAGES_PER_PAGE,
      orderBy: { field: 'createdAt', direction: 'ASC' },
    });

    const updates: Pick<MastraDBMessage, 'id' | 'content'>[] = [];
    for (const message of messages) {
      const parts = message.content?.parts;
      if (!Array.isArray(parts) || !parts.some(isObservationalMemoryPart)) continue;
      const kept = parts.filter(part => !isObservationalMemoryPart(part));
      if (kept.length === 0) markerOnly.push(message);
      else updates.push({ id: message.id, content: { ...message.content, parts: kept } });
    }
    if (updates.length > 0) await storage.updateMessages({ messages: updates });
    if (!hasMore) break;
  }
  if (markerOnly.length === 0) return;

  // A branch needs the messages up to its branch point to exist, so those only lose their markers.
  const thread = await storage.getThreadById({ threadId });
  const branchPoints = (thread ? await listChildThreads(storage, thread) : []).flatMap(child => {
    const branch = parseThreadBranchMetadata(child);
    return branch ? [{ createdAt: branch.branchPointCreatedAt, id: branch.branchPointMessageId }] : [];
  });
  const isBranched = (message: MastraDBMessage) =>
    branchPoints.some(branchPoint => compareMessageTuples(message, branchPoint) <= 0);

  const emptied = markerOnly.filter(isBranched);
  if (emptied.length > 0) {
    await storage.updateMessages({
      messages: emptied.map(({ id, content }) => ({ id, content: { ...content, parts: [] } })),
    });
  }
  const unused = markerOnly.filter(message => !isBranched(message));
  if (unused.length > 0) await storage.deleteMessages(unused.map(message => message.id));
}
