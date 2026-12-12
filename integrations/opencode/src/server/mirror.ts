import type { MastraDBMessage } from '@mastra/core/agent';
import type { MemoryStorage } from '@mastra/core/storage';
import { warn } from './log.js';
import type { Runtime } from './runtime.js';
import { CHECKPOINT_METADATA_KEY } from './units.js';
import type { MastraPart, UnitDraft } from './units.js';

/** Insert only. */
export interface Mirror {
  /**
   * `stored` holds the stored copy of each draft, in draft order, read fresh on every call so the
   * caller may mutate it. `clock` dates rows first seen outside the hot path.
   */
  sync(
    sessionID: string,
    drafts: UnitDraft[],
    clock?: (hostId: string) => Date | undefined,
  ): Promise<{ stored: MastraDBMessage[]; added: MastraDBMessage[] }>;
  /** Deletes `hostId` and every later unit; returns the deleted ids. */
  removeFrom(sessionID: string, hostId: string): Promise<string[]>;
  clear(sessionID: string): Promise<void>;
}

/**
 * OM's buffering cursor is the newest covered message plus 1 ms and equal timestamps count as one
 * point (async-buffer.ts, `getUnobservedMessages`), so units sit 2 ms apart.
 */
const GAP_MS = 2;

/** Well under SQLite's bound-parameter limit. */
const ID_BATCH = 500;

interface Ledger {
  ids: Set<string>;
  /** Newest `createdAt` ever assigned in ms, removed rows included. */
  last: number;
}

/** Thread scope: each session is its own resource, matching the thread row the history writer creates. */
export function resourceIdOf(sessionID: string): string {
  return sessionID;
}

// Message ids are `msg_` + 12 hex digits of time and counter + 14 random characters, so they sort
// by creation as strings (schema/src/identifier.ts). Fork copies are `<fork event id as msg_>_<seq>`
// (core/src/session/projector.ts).
const FORKED = /^(msg_[0-9a-f]{12}[0-9A-Za-z]{14})_(\d+)$/;

/**
 * Negative when `a` was created first; same-prefix fork copies compare by `seq`. Known limit:
 * creation order is not history order for queued prompts, which keep their queue-time id
 * (core/src/session/inbox.ts), or caller-supplied ids.
 */
export function compareMessageIds(a: string, b: string): number {
  const forkA = FORKED.exec(a);
  const forkB = FORKED.exec(b);
  if (forkA && forkB && forkA[1] === forkB[1]) return Number(forkA[2]) - Number(forkB[2]);
  return a < b ? -1 : a > b ? 1 : 0;
}

export function forkCopy(id: string): { prefix: string; seq: number } | undefined {
  const match = FORKED.exec(id);
  return match ? { prefix: match[1]!, seq: Number(match[2]) } : undefined;
}

/**
 * Insert-only mirror of OpenCode rows. It caches no message objects: the engine mutates list
 * messages in place and buffering writes markers onto stored rows, so `stored` is read from
 * storage on every `sync`. Per session it keeps only ids and the newest `createdAt`, rebuilt from
 * storage after a restart.
 */
export function createMirror(runtime: Runtime): Mirror {
  const ledgers = new Map<string, Ledger>();
  const queues = new Map<string, Promise<unknown>>();

  // Two concurrent syncs would both see a unit as new and stamp it twice.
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
     * Never rewrites a stored unit: its stored copy may hold engine markers and seals. A draft
     * with no stored copy (stripped by persistence, or its id belongs to another session) is in
     * neither result and raises nothing; OM never saw it, so the caller keeps it in the request.
     */
    sync(sessionID, drafts, clock) {
      return serial(sessionID, async () => {
        const om = runtime.engine(sessionID);
        const storage = om.getStorage();
        const ledger = await ledgerOf(storage, sessionID);

        const unique = new Map<string, UnitDraft>();
        for (const draft of drafts) if (!unique.has(draft.hostId)) unique.set(draft.hostId, draft);
        // Fork and attach write rows outside the ledger.
        const unknown = [...unique.keys()].filter(id => !ledger.ids.has(id));
        for (const message of await readByIds(storage, unknown)) {
          if (message.threadId === sessionID) {
            note(ledger, message);
            continue;
          }
          // Saving would upsert the row by id and move it out of its own session.
          ledger.ids.add(message.id);
          warn(`Message ${message.id} is stored in another session; it is not mirrored into ${sessionID}`);
        }

        const fresh: MastraDBMessage[] = [];
        // Only stored rows advance the ledger, so retrying a dropped draft does not push later units forward.
        let cursor = ledger.last;
        for (const draft of unique.values()) {
          if (ledger.ids.has(draft.hostId)) continue;
          const requested = clock?.(draft.hostId)?.getTime();
          const base = requested !== undefined && Number.isFinite(requested) ? requested : Date.now();
          cursor = Math.max(base, cursor + GAP_MS);
          fresh.push(toMessage(sessionID, draft, cursor));
        }
        if (fresh.length > 0) await om.persistMessages(fresh, sessionID, resourceIdOf(sessionID));

        const rows = (await readByIds(storage, [...unique.keys()])).filter(m => m.threadId === sessionID);
        const read = new Map(rows.map(message => [message.id, message]));
        for (const message of rows) note(ledger, message);
        const stored = [...unique.keys()].flatMap(id => {
          const message = read.get(id);
          return message === undefined ? [] : [message];
        });
        const freshIds = new Set(fresh.map(message => message.id));
        return { stored, added: stored.filter(message => freshIds.has(message.id)) };
      });
    },

    /**
     * Deletes `hostId` and every later unit in stored order (`createdAt`, then id). Pass the first
     * unit at or after the revert boundary; an unstored id falls back to id order, which misses
     * queued prompts and caller-supplied ids (`compareMessageIds`).
     */
    removeFrom(sessionID, hostId) {
      return serial(sessionID, async () => {
        const storage = runtime.engine(sessionID).getStorage();
        const messages = await threadMessages(storage, sessionID);
        let start = messages.findIndex(message => message.id === hostId);
        if (start === -1) start = messages.findIndex(message => compareMessageIds(message.id, hostId) > 0);
        if (start === -1) return [];
        const removed = messages.slice(start).map(message => message.id);
        await storage.deleteMessages(removed);
        // The OM cursor may sit past the removed rows; a new unit stamped before it would count as observed.
        const ledger: Ledger = { ids: new Set(), last: ledgers.get(sessionID)?.last ?? 0 };
        for (const message of messages) note(ledger, message);
        for (const id of removed) ledger.ids.delete(id);
        ledgers.set(sessionID, ledger);
        return removed;
      });
    },

    clear(sessionID) {
      return serial(sessionID, async () => {
        ledgers.delete(sessionID);
        await runtime.engine(sessionID).getStorage().deleteThread({ threadId: sessionID });
      });
    },
  };
}

// Every part carries the unit's `createdAt`: idle activation reads the newest part's, and the list
// would otherwise stamp the current time when a later step saves the message again.
function toMessage(sessionID: string, draft: UnitDraft, createdAt: number): MastraDBMessage {
  const metadata: Record<string, unknown> = {};
  const model = draft.model;
  if (draft.role === 'assistant' && model !== undefined) {
    metadata.provider = model.provider;
    metadata.modelId = model.modelId;
  }
  // Other host metadata could carry a `mastra` key, which the engine owns for seals.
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
      parts: draft.parts.map(part => ({ ...structuredClone(part), createdAt }) as MastraPart),
      ...(Object.keys(metadata).length > 0 ? { metadata } : {}),
    },
  };
}

function note(ledger: Ledger, message: MastraDBMessage): void {
  ledger.ids.add(message.id);
  const at = new Date(message.createdAt).getTime();
  if (Number.isFinite(at) && at > ledger.last) ledger.last = at;
}

async function threadMessages(storage: MemoryStorage, sessionID: string): Promise<MastraDBMessage[]> {
  const { messages } = await storage.listMessages({
    threadId: sessionID,
    perPage: false,
    orderBy: { field: 'createdAt', direction: 'ASC' },
  });
  return [...messages].sort(byTime);
}

// Cloned because some stores, such as the in-memory one, hand out their own objects.
async function readByIds(storage: MemoryStorage, ids: string[]): Promise<MastraDBMessage[]> {
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += ID_BATCH) batches.push(ids.slice(i, i + ID_BATCH));
  const results = await Promise.all(batches.map(messageIds => storage.listMessagesById({ messageIds })));
  return results.flatMap(({ messages }) => messages.map(message => structuredClone(message)));
}

function byTime(a: MastraDBMessage, b: MastraDBMessage): number {
  const diff = new Date(a.createdAt).getTime() - new Date(b.createdAt).getTime();
  return diff !== 0 ? diff : compareMessageIds(a.id, b.id);
}
