import type { MemoryStorage } from '@mastra/core/storage';
import { CHECKPOINT_METADATA_KEY } from '../host/hook-messages.js';
import { compareMessageIds } from '../host/message-ids.js';
import type { MastraDBMessage, MastraPart, Mirror, Runtime, UnitDraft } from './contracts.js';
import { warn } from './log.js';

/**
 * Minimum gap between the `createdAt` of two units of one session. OM's buffering cursor is the
 * newest covered message plus 1 ms, and messages with equal timestamps are treated as one point
 * in time (packages/memory/src/processors/observational-memory/observation-strategies/async-buffer.ts,
 * observational-memory.ts `getUnobservedMessages`). With 2 ms the next unit always lies past the
 * cursor.
 */
const GAP_MS = 2;

/** Ids per `listMessagesById` call, well under SQLite's bound-parameter limit. */
const ID_BATCH = 500;

/** Per-session bookkeeping. Never message objects: see {@link createMirror}. */
interface Ledger {
  ids: Set<string>;
  /** `createdAt` in ms of the newest stored unit, or 0. */
  last: number;
}

/**
 * The resource id of a session's thread. Thread scope only, so each session is its own resource;
 * this matches the thread row the history writer creates when none exists.
 */
export function resourceIdOf(sessionID: string): string {
  return sessionID;
}

/**
 * Creates the insert-only mirror of OpenCode rows in Mastra storage.
 *
 * The mirror keeps no message objects between calls. Background buffering writes markers onto
 * stored rows directly, and inside a call the engine mutates the objects its `MessageList` holds
 * (parts reassigned and trimmed, seal metadata written). A cached object shared with a list would
 * be corrupted and an unshared one would go stale, so `stored` is read from storage on every
 * `sync`. Per session it keeps only the stored host ids and the newest `createdAt`, which is all
 * it needs to stay insert-only and keep timestamps increasing. That ledger is rebuilt from
 * storage when missing, which covers a server restart.
 */
export function createMirror(runtime: Runtime): Mirror {
  const ledgers = new Map<string, Ledger>();
  const queues = new Map<string, Promise<unknown>>();

  /**
   * Runs mirror operations of one session one at a time. Two concurrent syncs would otherwise
   * both see a unit as new and assign it two timestamps.
   */
  const serial = <T>(sessionID: string, task: () => Promise<T>): Promise<T> => {
    const previous = queues.get(sessionID) ?? Promise.resolve();
    const result = previous.then(task, task);
    const tail = result.catch(() => {});
    queues.set(sessionID, tail);
    void tail.then(() => {
      if (queues.get(sessionID) === tail) queues.delete(sessionID);
    });
    return result;
  };

  /** The session's ledger, read from storage when this process has none. */
  const ledgerOf = async (storage: MemoryStorage, sessionID: string): Promise<Ledger> => {
    let ledger = ledgers.get(sessionID);
    if (ledger === undefined) {
      ledger = { ids: new Set(), last: 0 };
      for (const message of await threadMessages(storage, sessionID)) note(ledger, message);
      ledgers.set(sessionID, ledger);
    }
    return ledger;
  };

  return {
    /**
     * Inserts the drafts not stored yet and returns every draft's stored copy, in draft order.
     * A stored unit is never rewritten, even when the host copy differs, because the stored copy
     * may hold markers and seals the engine wrote.
     *
     * A draft can end up with no stored copy in this session: persistence drops a message whose
     * parts all filter out (`filterMessagesForPersistence` in @mastra/core), and a draft whose id
     * belongs to a row of another session is never written. Such a draft is in neither `stored`
     * nor `added`, and no error is raised, because the hook must not fail over one row. OM has
     * never seen that unit, so it cannot have observed it: the caller keeps its hook messages in
     * the request. A dropped draft is tried again on the next call; a foreign id is not.
     */
    sync(sessionID, drafts, clock) {
      return serial(sessionID, async () => {
        const om = runtime.engine(sessionID);
        const storage = om.getStorage();
        const ledger = await ledgerOf(storage, sessionID);

        const unique = new Map<string, UnitDraft>();
        for (const draft of drafts) if (!unique.has(draft.hostId)) unique.set(draft.hostId, draft);
        // Rows another path wrote (fork, attach) are not in the ledger; checking storage before
        // inserting keeps those insert-only too.
        const unknown = [...unique.keys()].filter((id) => !ledger.ids.has(id));
        for (const message of await readByIds(storage, unknown)) {
          if (message.threadId === sessionID) {
            note(ledger, message);
            continue;
          }
          // Saving would upsert the row by id, moving it out of its own session and overwriting
          // it. OpenCode ids are unique, so this means another writer reused one; leave both alone.
          ledger.ids.add(message.id);
          warn(`Message ${message.id} is stored in another session; it is not mirrored into ${sessionID}`);
        }

        const fresh: MastraDBMessage[] = [];
        // Timestamps are reserved locally and only reach the ledger through rows that were stored,
        // so retrying a draft persistence keeps dropping does not push later units forward.
        let cursor = ledger.last;
        for (const draft of unique.values()) {
          if (ledger.ids.has(draft.hostId)) continue;
          const requested = clock?.(draft.hostId)?.getTime();
          const base = requested !== undefined && Number.isFinite(requested) ? requested : Date.now();
          cursor = Math.max(base, cursor + GAP_MS);
          fresh.push(toMessage(sessionID, draft, cursor));
        }
        if (fresh.length > 0) await om.persistMessages(fresh, sessionID, resourceIdOf(sessionID));

        const rows = (await readByIds(storage, [...unique.keys()])).filter((m) => m.threadId === sessionID);
        const read = new Map(rows.map((message) => [message.id, message]));
        // Only rows that came back are stored: persistence drops a message whose parts all filter
        // out, and marking that id as stored would skip it on every later call.
        for (const message of rows) note(ledger, message);
        const stored = [...unique.keys()].flatMap((id) => {
          const message = read.get(id);
          return message === undefined ? [] : [message];
        });
        const freshIds = new Set(fresh.map((message) => message.id));
        return { stored, added: stored.filter((message) => freshIds.has(message.id)) };
      });
    },

    /**
     * Deletes the unit with `hostId` and every later unit of the session in stored order
     * (`createdAt`, then id), for a revert. Reads the whole thread so rows this process never saw
     * are removed too. Returns the removed ids, oldest first.
     *
     * The caller should pass the first unit at or after the revert boundary (src/host/revert.ts).
     * When `hostId` is not stored, the last resort is the first unit whose id sorts after it
     * (src/host/message-ids.ts). That misses a prompt queued before the boundary row and delivered
     * after it, which keeps its queue-time id (packages/core/src/session/inbox.ts line 133), and
     * any caller-supplied id (packages/core/src/session/session.ts lines 239 and 275): OpenCode
     * deletes those rows and the mirror keeps them.
     */
    removeFrom(sessionID, hostId) {
      return serial(sessionID, async () => {
        const storage = runtime.engine(sessionID).getStorage();
        const messages = await threadMessages(storage, sessionID);
        let start = messages.findIndex((message) => message.id === hostId);
        if (start === -1) start = messages.findIndex((message) => compareMessageIds(message.id, hostId) > 0);
        if (start === -1) return [];
        const removed = messages.slice(start).map((message) => message.id);
        await storage.deleteMessages(removed);
        // `last` keeps the newest timestamp ever assigned, removed rows included. The OM cursor
        // may already sit past them, and a new unit stamped at or before it would count as observed.
        const ledger: Ledger = { ids: new Set(), last: ledgers.get(sessionID)?.last ?? 0 };
        for (const message of messages) note(ledger, message);
        for (const id of removed) ledger.ids.delete(id);
        ledgers.set(sessionID, ledger);
        return removed;
      });
    },

    /** Deletes the session's thread and all its units. */
    clear(sessionID) {
      return serial(sessionID, async () => {
        ledgers.delete(sessionID);
        await runtime.engine(sessionID).getStorage().deleteThread({ threadId: sessionID });
      });
    },
  };
}

/**
 * Builds the stored message for a new unit. Every part carries the unit's `createdAt`: the engine
 * takes the newest part's `createdAt` as the last activity time for idle activation, and the list
 * stamps the current time on parts without one, which would make the stored copy drift from the
 * draft when a later step saves it again.
 */
function toMessage(sessionID: string, draft: UnitDraft, createdAt: number): MastraDBMessage {
  const metadata: Record<string, unknown> = {};
  const model = draft.model;
  if (draft.role === 'assistant' && model !== undefined) {
    metadata.provider = model.provider;
    metadata.modelId = model.modelId;
  }
  // Only the plugin's own entry is kept from host metadata. Anything else could hold a `mastra`
  // key, which the engine owns for seals.
  const own = draft.metadata?.[CHECKPOINT_METADATA_KEY];
  if (own !== undefined) metadata[CHECKPOINT_METADATA_KEY] = structuredClone(own);
  return {
    id: draft.hostId,
    role: draft.role,
    createdAt: new Date(createdAt),
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    type: 'text',
    content: {
      format: 2,
      parts: draft.parts.map((part) => ({ ...structuredClone(part), createdAt }) as MastraPart),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
  };
}

/** Records a stored message in the ledger. */
function note(ledger: Ledger, message: MastraDBMessage): void {
  ledger.ids.add(message.id);
  const at = new Date(message.createdAt).getTime();
  if (Number.isFinite(at) && at > ledger.last) ledger.last = at;
}

/** Every message of the session's thread, oldest first. Read for ids and times only, never returned. */
async function threadMessages(storage: MemoryStorage, sessionID: string): Promise<MastraDBMessage[]> {
  const { messages } = await storage.listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  return [...messages].sort(byTime);
}

/**
 * The stored messages with the given ids, in any thread, as fresh objects the caller may mutate.
 * The clone matters for stores that hand out their own objects, such as the in-memory store.
 */
async function readByIds(storage: MemoryStorage, ids: string[]): Promise<MastraDBMessage[]> {
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_BATCH) batches.push(ids.slice(i, i + ID_BATCH));
  const results = await Promise.all(batches.map((messageIds) => storage.listMessagesById({ messageIds })));
  return results.flatMap(({ messages }) => messages.map((message) => structuredClone(message)));
}

/** Orders messages by `createdAt`, then by id creation order (src/host/message-ids.ts). */
function byTime(a: MastraDBMessage, b: MastraDBMessage): number {
  const diff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  return diff !== 0 ? diff : compareMessageIds(a.id, b.id);
}
