import type { MessageList } from '@mastra/core/agent';
import type { MemoryRunState } from '@mastra/core/memory';

import { isObservationalMemoryStateSnapshot } from '../observational-memory';
import type { MemoryContextProvider } from '../processor';

export async function loadMemoryContextMessages({
  memory,
  messageList,
  threadId,
  resourceId,
  runState,
  omitStateSnapshot,
  keepStateSnapshot,
}: {
  memory: MemoryContextProvider;
  messageList: MessageList;
  threadId: string;
  resourceId?: string;
  runState?: MemoryRunState;
  /** Leave out OM's stored extracted-values snapshot; read-only calls put those values in the system prompt. */
  omitStateSnapshot?: boolean;
  /** Load OM's stored extracted-values snapshot, so an unchanged one is not sent again. */
  keepStateSnapshot?: boolean;
}): Promise<Awaited<ReturnType<MemoryContextProvider['getContext']>>> {
  const ctx = await memory.getContext({ threadId, resourceId, runState, keepStateSnapshot });

  if (omitStateSnapshot) {
    // Semantic recall runs first and can add a stored snapshot as a neighbour of a recalled message.
    const recalled = messageList.get.all.db().filter(isObservationalMemoryStateSnapshot);
    if (recalled.length) messageList.removeByIds(recalled.map(msg => msg.id));
  }

  const messages = ctx.messages.filter(
    msg => msg.role !== 'system' && !(omitStateSnapshot && isObservationalMemoryStateSnapshot(msg)),
  );
  if (messages.length) messageList.add(messages, 'memory');

  return ctx;
}
