import type { IMastraLogger } from '../logger';
import type { MastraDBMessage, MessageList } from './message-list';
import { advancesToolPart, isUnfinishedToolPart } from './message-list/utils/tool-invocation-state';

// A metadata resave writes the whole row. Never rewrite another turn's unfinished call
// just to cache its token count: it could finish between our read and our write.
export async function filterHistoryResaves(
  list: MessageList,
  marked: MastraDBMessage[],
  messages: MastraDBMessage[],
  generatedIds: string[],
  threadId: string,
  lookup: (ids: string[]) => Promise<MastraDBMessage[] | undefined>,
  logger?: IMastraLogger,
) {
  const history = new Set(
    marked
      .filter(m => m.content.parts.some(p => p.type === 'tool-invocation' && isUnfinishedToolPart(p)))
      .map(m => m.id),
  );
  if (!history.size) return messages;
  for (const m of list.getPersisted.input.db()) history.delete(m.id);
  for (const id of generatedIds) history.delete(id);
  if (!history.size) return messages;

  // Already saved replies can carry new approval metadata. Check these against
  // storage because this set can also include history promoted to a response.
  const responses = new Set(list.getPersisted.response.db().map(m => m.id));
  const check = [...history].filter(id => responses.has(id));
  let stored: MastraDBMessage[] = [];
  try {
    if (check.length) stored = (await lookup(check)) ?? [];
  } catch (error) {
    logger?.warn('Skipping unverified tool history during message save', { error });
  }
  const byId = new Map(stored.filter(m => m.threadId === threadId).map(m => [m.id, m]));
  return messages.filter(message => {
    if (!history.has(message.id)) return true;
    if (!responses.has(message.id)) return false;
    const current = byId.get(message.id);
    if (!current) return false;
    return message.content.parts.every(
      part =>
        part.type !== 'tool-invocation' ||
        !isUnfinishedToolPart(part) ||
        current.content.parts.some(
          p =>
            p.type === 'tool-invocation' &&
            p.toolInvocation.toolCallId === part.toolInvocation.toolCallId &&
            !advancesToolPart(part, p),
        ),
    );
  });
}

/** Fold newer stored tool outcomes into recalled rows this run changed, so writing them back keeps both. */
export async function mergeStoredToolOutcomes(
  list: MessageList,
  messages: MastraDBMessage[],
  threadId: string,
  lookup: (ids: string[]) => Promise<MastraDBMessage[] | undefined>,
  logger?: IMastraLogger,
) {
  const recalled = list.getRememberedAndInputMessageIds();
  const ids = messages
    .filter(
      m =>
        m.role === 'assistant' &&
        recalled.has(m.id) &&
        m.content.parts.some(p => p.type === 'tool-invocation' && isUnfinishedToolPart(p)),
    )
    .map(m => m.id);
  if (!ids.length) return messages;
  let stored: MastraDBMessage[] = [];
  try {
    stored = (await lookup(ids)) ?? [];
  } catch (error) {
    logger?.warn('Could not check stored tool results during message save', { error });
  }
  const byId = new Map(stored.filter(m => m.threadId === threadId).map(m => [m.id, m]));
  return messages.map(message => {
    const current = ids.includes(message.id) ? byId.get(message.id) : undefined;
    if (!current) return message;
    let changed = false;
    const parts = message.content.parts.map(part => {
      if (part.type !== 'tool-invocation') return part;
      const newer = current.content.parts.find(
        p =>
          p.type === 'tool-invocation' &&
          p.toolInvocation.toolCallId === part.toolInvocation.toolCallId &&
          advancesToolPart(part, p),
      );
      if (newer) changed = true;
      return newer ?? part;
    });
    return changed ? { ...message, content: { ...message.content, parts } } : message;
  });
}
