import type { ThreadOMMetadata } from '@mastra/core/memory';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import type { MemoryStorage } from '@mastra/core/storage';
import { afterActivation } from '../late-results';

import { resolveThreadTitleUpdate } from './thread-title';

export async function saveObservationMetadata(
  storage: MemoryStorage,
  id: string,
  changes: ThreadOMMetadata,
  candidateTitle?: string,
  signal?: AbortSignal,
  activated?: string[],
) {
  signal?.throwIfAborted();
  const thread = await storage.updateThreadMetadata({
    id,
    update: current => {
      if (signal?.aborted) return undefined;
      const previous = getThreadOMMetadata(current.metadata);
      const { mastra } = setThreadOMMetadata(current.metadata, {
        ...changes,
        ...afterActivation(previous, activated),
        ...(changes.extracted && { extracted: { ...previous?.extracted, ...changes.extracted } }),
      });
      return { mastra };
    },
  });
  signal?.throwIfAborted();
  if (!thread) return;
  const newTitle = resolveThreadTitleUpdate(thread, candidateTitle);
  if (newTitle === undefined) return;
  const oldTitle = thread.title?.trim();
  await storage.patchThread({ id, title: newTitle });
  return { oldTitle, newTitle };
}
