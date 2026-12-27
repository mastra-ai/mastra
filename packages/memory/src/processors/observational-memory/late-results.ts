import type { MastraDBMessage, MessageList } from '@mastra/core/agent';
import type { ThreadOMMetadata } from '@mastra/core/memory';
import { getThreadOMMetadata, setThreadOMMetadata } from '@mastra/core/memory';
import type { MemoryStorage, ObservationalMemoryRecord } from '@mastra/core/storage';
import { getBufferedChunks } from './message-utils';

type PendingCall = {
  inheritedFrom?: string;
  messageId: string;
  toolCallId: string;
  shownAt?: number;
  cycleId?: string;
};
type Metadata = ThreadOMMetadata & { pendingCalls?: PendingCall[] };
// The actor, sync observation and background buffer can race in one turn. Share only the
// ID lookup, never metadata or the decision to deliver: those must reflect each fresh head.
const turnReads = new WeakMap<MessageList, { ids: Set<string>; messages: Promise<{ messages: MastraDBMessage[] }> }>();

export function beginLateResultTurn(list: MessageList) {
  turnReads.delete(list);
}

function pending(meta?: Metadata) {
  return Array.isArray(meta?.pendingCalls) ? meta.pendingCalls : [];
}

async function change(storage: MemoryStorage, id: string, update: (entries: PendingCall[]) => PendingCall[]) {
  return storage.updateThreadMetadata({
    id,
    update: thread => {
      const meta = getThreadOMMetadata(thread.metadata);
      const entries = pending(meta);
      const next = update(entries);
      if (next.length === entries.length && next.every((e, i) => e === entries[i])) return undefined;
      const values: Metadata = { ...meta, pendingCalls: next };
      return { mastra: setThreadOMMetadata(thread.metadata, values).mastra };
    },
  });
}

export async function copyPendingCalls(
  storage: MemoryStorage,
  id: string,
  metadata: Record<string, unknown> | undefined,
  map: Record<string, string>,
) {
  const entries = pending(getThreadOMMetadata(metadata));
  if (entries.length)
    await change(storage, id, () =>
      entries.flatMap(entry => {
        const messageId = map[entry.messageId];
        return messageId ? [{ ...entry, inheritedFrom: undefined, messageId }] : [];
      }),
    );
}

export function inheritPendingCalls(
  childMetadata: Record<string, unknown> | undefined,
  parentMetadata: Record<string, unknown> | undefined,
  messages: MastraDBMessage[],
) {
  const entries = pending(getThreadOMMetadata(parentMetadata));
  if (!entries.length) return {};
  // Branches reference the original message rather than copying it like clones do.
  const owners = new Map(messages.map(m => [m.id, m.threadId]));
  const pendingCalls = entries.flatMap(entry => {
    const inheritedFrom = owners.get(entry.messageId);
    return inheritedFrom ? [{ ...entry, inheritedFrom }] : [];
  });
  const values: Metadata = { pendingCalls };
  return pendingCalls.length ? { mastra: setThreadOMMetadata(childMetadata, values).mastra } : {};
}

export function afterActivation(meta: Metadata | undefined, cycles?: string[]) {
  const entries = pending(meta);
  return cycles && entries.length
    ? { pendingCalls: entries.filter(e => !e.cycleId || !cycles.includes(e.cycleId)) }
    : {};
}

function calls(messages: MastraDBMessage[]) {
  return messages.flatMap(m =>
    m.content.parts.flatMap(part =>
      part.type === 'tool-invocation'
        ? [{ messageId: m.id, toolCallId: part.toolInvocation.toolCallId, state: String(part.toolInvocation.state) }]
        : [],
    ),
  );
}
function settled(state: string) {
  return state === 'result' || state === 'output-error' || state === 'output-denied';
}

// The copy is for model input only. In particular, it must never enter a cursor or a seal write.
async function load(
  storage: MemoryStorage,
  id: string,
  entries: PendingCall[],
  present: MastraDBMessage[],
  list?: MessageList,
  first?: Date,
  tracked: PendingCall[] = entries,
) {
  if (!entries.length) return [];
  const seen = new Set(
    calls(present)
      .filter(c => settled(c.state))
      .map(c => c.toolCallId),
  );
  const needed = entries.filter(e => !seen.has(e.toolCallId));
  if (!needed.length) return [];
  let read = list && turnReads.get(list);
  if (!read) {
    // The prompt still needs results held by chunks that the Observer skips.
    const ids = new Set(tracked.map(e => e.messageId));
    read = { ids, messages: storage.listMessagesById({ messageIds: [...ids] }) };
    if (list) turnReads.set(list, read);
  }
  let stored: MastraDBMessage[];
  try {
    ({ messages: stored } = await read.messages);
  } catch {
    return [];
  }
  const missing = new Set<string>();
  const partials: MastraDBMessage[] = [];
  for (const entry of needed) {
    // Entries added after this turn's lookup must wait for a fresh read, not be deleted.
    if (!read.ids.has(entry.messageId)) continue;
    const source = stored.find(m => m.id === entry.messageId && m.threadId === (entry.inheritedFrom ?? id));
    const part = source?.content.parts.find(
      p => p.type === 'tool-invocation' && p.toolInvocation.toolCallId === entry.toolCallId,
    );
    if (!source || part?.type !== 'tool-invocation') {
      missing.add(entry.toolCallId);
      continue;
    }
    if (!settled(part.toolInvocation.state)) continue;
    partials.push({
      ...source,
      id: `om-late-result:${entry.toolCallId}`,
      createdAt: new Date(entry.shownAt ?? (first ?? source.createdAt).getTime() - 1),
      content: { format: 2, parts: [part], metadata: { mastra: { sealed: true } } },
    });
  }
  if (missing.size || (first && partials.length && needed.some(e => e.shownAt === undefined))) {
    const shown = first ? new Set(calls(partials).map(c => c.toolCallId)) : undefined;
    const updated = await change(storage, id, current =>
      current
        .filter(e => !missing.has(e.toolCallId))
        .map(e =>
          first && shown?.has(e.toolCallId) && e.shownAt === undefined ? { ...e, shownAt: first.getTime() - 1 } : e,
        ),
    );
    if (updated && first) {
      const latest = pending(getThreadOMMetadata(updated.metadata));
      for (const m of partials) {
        const at = latest.find(e => m.id === `om-late-result:${e.toolCallId}`)?.shownAt;
        if (at !== undefined) m.createdAt = new Date(at);
      }
    }
  }
  return partials;
}

export async function addLateResults(
  storage: MemoryStorage,
  id: string,
  meta: Metadata | undefined,
  list: MessageList,
) {
  const entries = pending(meta);
  if (!entries.length) return;
  const all = list.get.all.db();
  const input = list.get.input.db()[0];
  let index = all.findIndex(m => m.id === input?.id);
  if (index < 0) return;
  while (index > 0) {
    const previous = new Set(calls([all[index - 1]!]).map(c => c.toolCallId));
    if (!calls([all[index]!]).some(c => previous.has(c.toolCallId))) break;
    index--;
  }
  const partials = await load(storage, id, entries, all, list, all[index]!.createdAt);
  if (partials.length) list.add(partials, 'memory', { merge: false });
}

export async function observationInput(
  storage: MemoryStorage,
  id: string,
  meta: Metadata | undefined,
  record: ObservationalMemoryRecord,
  messages: MastraDBMessage[],
  list?: MessageList,
) {
  const entries = pending(meta);
  const known = calls(messages);
  const active = getBufferedChunks(record);
  const eligible = entries.filter(e => !e.cycleId || !active.some(c => c.cycleId === e.cycleId));
  // Check only the messages this observation sends. The actor's history can hold a settled
  // call whose message the cursor already passed, and the Observer would then never see it.
  const partials = await load(storage, id, eligible, messages, list, undefined, entries);
  const delivered = new Set([...known, ...calls(partials)].filter(c => settled(c.state)).map(c => c.toolCallId));
  const additions = known.filter(c => !settled(c.state) && !delivered.has(c.toolCallId));
  return {
    messages: partials.length ? [...partials, ...messages] : messages,
    async record() {
      // Record pending calls before the boundary can advance. An extra entry is safer than a lost result.
      if (additions.length)
        await change(storage, id, current => {
          const next = [...current];
          for (const { messageId, toolCallId } of additions) {
            if (!next.some(e => e.toolCallId === toolCallId)) next.push({ messageId, toolCallId });
          }
          for (const dropped of next.splice(0, Math.max(0, next.length - 50)))
            console.warn('Dropped pending observation call', id, dropped.messageId, dropped.toolCallId);
          return next;
        });
    },
    async commit(cycleId?: string) {
      if (!delivered.size || !entries.length) return;
      await change(storage, id, current =>
        cycleId
          ? current.map(e => (delivered.has(e.toolCallId) ? { ...e, cycleId } : e))
          : current.filter(e => !delivered.has(e.toolCallId)),
      );
    },
  };
}
