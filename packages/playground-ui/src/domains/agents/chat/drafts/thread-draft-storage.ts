import { v4 as uuid } from '@lukeed/uuid';
import { openDB } from 'idb';
import type { DBSchema, IDBPObjectStore } from 'idb';
import { z } from 'zod';
import type { ComposerAttachment } from '../attachments/composer-attachments';

export interface ThreadDraft {
  text: string;
  attachments: ComposerAttachment[];
}

/**
 * A message that left the composer and may not have landed. Its id is the message's own, the one its bubble and the
 * server's copy carry, so it tells this send from any other and history can show that it landed.
 */
export interface PendingSend {
  id: string;
  text: string;
}

/**
 * Where a tab keeps a send until a draft record can. A storage step reads it as the step runs, and once the step
 * committed with the send in the record, or its text in the draft, tells the tab to let go of its copy before the
 * next step runs.
 */
export interface TabPendingSend {
  read(): PendingSend | undefined;
  release(id: string): void;
}

/**
 * `release` names sends whose text the saved draft holds, or that landed, so neither the record nor `tab` keeps
 * them.
 */
interface SendsKeptApart {
  release?: readonly string[];
  tab?: TabPendingSend;
}

const DATABASE = 'mastra-composer-drafts';
const MAX_DRAFTS = 20;
const MAX_LENGTH = 50_000;
const MAX_AGE = 7 * 24 * 60 * 60 * 1000;
const MAX_DRAFT_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_BYTES = 50 * 1024 * 1024;
const pendingSendSchema = z.object({ id: z.string(), text: z.string().max(MAX_LENGTH) });
const recordSchema = z.object({
  key: z.string(),
  text: z.string().max(MAX_LENGTH),
  updatedAt: z.number().finite(),
  bytes: z.number().nonnegative().finite().optional(),
  // Kept apart from the text until it is given back, so the text it joins never holds it twice.
  pendingSend: pendingSendSchema.optional(),
  attachments: z
    .array(
      z.object({
        id: z.string(),
        name: z.string(),
        contentType: z.string(),
        kind: z.enum(['image', 'pdf', 'video', 'text', 'file']),
        isUrl: z.boolean(),
        file: z.custom<Blob>(value => value instanceof Blob),
        fileName: z.string(),
        lastModified: z.number().finite(),
      }),
    )
    .max(20),
});
type DraftRecord = z.infer<typeof recordSchema>;
interface DraftDatabase extends DBSchema {
  drafts: { key: string; value: DraftRecord; indexes: { retention: [number, number] } };
}
type DraftStore = IDBPObjectStore<DraftDatabase, ['drafts'], 'drafts', 'readwrite'>;
const draftKeySchema = z.tuple([
  z.string().nullish(),
  z.string().nullish(),
  z.string().nullish(),
  z.string(),
  z.string(),
]);
const anonymousDraftSessionKey = 'mastra-anonymous-draft-session';

export function scopeAnonymousDraftKey(key: string): string | undefined {
  try {
    const parsed = draftKeySchema.safeParse(JSON.parse(key));
    if (!parsed.success) return undefined;
    if (parsed.data[2]) return key;
    const session = window.sessionStorage;
    let id = session.getItem(anonymousDraftSessionKey);
    if (!id) {
      id = uuid();
      session.setItem(anonymousDraftSessionKey, id);
    }
    return JSON.stringify([parsed.data[0], parsed.data[1], `anonymous-session:${id}`, parsed.data[3], parsed.data[4]]);
  } catch {
    return undefined;
  }
}

export function getDraftUserScope(key: string): string | undefined {
  try {
    const parsed = draftKeySchema.safeParse(JSON.parse(key));
    return parsed.success && parsed.data[2] ? JSON.stringify(parsed.data.slice(0, 3)) : undefined;
  } catch {
    return undefined;
  }
}

export class DraftLimitError extends Error {}
const isFresh = (updatedAt: number) => updatedAt <= Date.now() && Date.now() - updatedAt < MAX_AGE;
const byteSize = (record: DraftRecord) =>
  (record.text.length + (record.pendingSend ? record.pendingSend.id.length + record.pendingSend.text.length : 0)) * 2 +
  record.attachments.reduce(
    (total, attachment) => total + attachment.file.size + (attachment.name.length + attachment.contentType.length) * 2,
    0,
  );

/** Puts `given` before `text`, a blank line apart, so what was typed since stays below it. */
export const withGivenBack = (text: string, given: string) => (text.trim() ? `${given}\n\n${text}` : given);

// Serialize reads as well as writes so a remount sees the outgoing controller's flush. `committed` runs before the
// next step starts, so what it changes outside storage is in place for that step.
let pending: Promise<unknown> = Promise.resolve();
function transaction<T>(operation: (store: DraftStore) => Promise<T>, committed?: (value: T) => void): Promise<T> {
  const result = pending.then(async () => {
    const db = await openDB<DraftDatabase>(DATABASE, 3, {
      async upgrade(db, oldVersion, _newVersion, tx) {
        const store = oldVersion < 1 ? db.createObjectStore('drafts', { keyPath: 'key' }) : tx.objectStore('drafts');
        if (oldVersion < 2) {
          store.createIndex('retention', ['updatedAt', 'bytes']);
          let cursor = await store.openCursor();
          while (cursor) {
            const parsed = recordSchema.safeParse(cursor.value);
            if (parsed.success) await cursor.update({ ...parsed.data, bytes: byteSize(parsed.data) });
            cursor = await cursor.continue();
          }
        }
      },
    });
    const tx = db.transaction('drafts', 'readwrite');
    const done = tx.done;
    try {
      const value = await operation(tx.store);
      await done;
      committed?.(value);
      return value;
    } catch (error) {
      try {
        tx.abort();
      } catch {
        /* The failed transaction may already have aborted. */
      }
      await done.catch(() => {});
      throw error;
    } finally {
      db.close();
    }
  });
  pending = result.catch(() => {});
  return result;
}

// A record past its age or size limits counts as gone, and goes.
async function getRecord(store: DraftStore, key: string): Promise<DraftRecord | undefined> {
  const raw = await store.get(key);
  if (raw === undefined) return undefined;
  const parsed = recordSchema.safeParse(raw);
  if (parsed.success && isFresh(parsed.data.updatedAt) && byteSize(parsed.data) <= MAX_DRAFT_BYTES) return parsed.data;
  await store.delete(key);
  return undefined;
}

function toDraft(record: DraftRecord | undefined): ThreadDraft {
  if (!record) return { text: '', attachments: [] };
  return {
    text: record.text,
    attachments: record.attachments.map(({ fileName, lastModified, ...attachment }) => ({
      ...attachment,
      file: new File([attachment.file], fileName, { type: attachment.file.type, lastModified }),
    })),
  };
}

export function readThreadDraft(key: string): Promise<ThreadDraft> {
  return transaction(async store => toDraft(await getRecord(store, key)));
}

// Text held before a key's saved draft was read goes after the saved text, so neither is lost.
function appendHeld(saved: ThreadDraft, held: ThreadDraft): ThreadDraft {
  let text = held.text || saved.text;
  if (held.text && saved.text.trim()) text = `${saved.text}\n\n${held.text}`;
  return { text, attachments: [...saved.attachments, ...held.attachments] };
}

// The record's pending send after a save: `released` names sends the saved draft holds or that landed.
const keptSend = (stored: PendingSend | undefined, released: readonly string[] = []) =>
  stored && released.includes(stored.id) ? undefined : stored;

const releaseFromTab = ({ release = [], tab }: SendsKeptApart) => release.forEach(id => tab?.release(id));

// A send past the text limit would fail every save of the record it joined, so it stays in the tab.
const fitsRecord = (send: PendingSend | undefined) => (send && send.text.length <= MAX_LENGTH ? send : undefined);

/**
 * Runs `operation`, which reads before it writes, in one storage step. When the read worked but the write did not,
 * what it meant to save comes back with the reason in `error`, and nothing from the step is kept. Rejects only when
 * the read fails.
 */
async function readThenWrite<T>(
  operation: (store: DraftStore, read: (result: T) => void) => Promise<T>,
  committed: (value: T) => void,
): Promise<{ result: T; error?: unknown }> {
  const read: { value?: { result: T } } = {};
  try {
    return {
      result: await transaction(store => operation(store, result => (read.value = { result })), committed),
    };
  } catch (error) {
    // A write can also fail as the step commits, after the operation returned.
    if (!read.value) throw error;
    return { result: read.value.result, error };
  }
}

/**
 * The first step a composer takes on `key`: reads the saved draft, puts `held` after it, and moves the tab's send
 * into a record that keeps none, unless `release` names it, as `held` holds its text. Writes only what changes, so
 * with nothing to change it is a read and cannot undo another composer's save.
 */
export async function openThreadDraft(
  key: string,
  { held, ...sends }: { held: ThreadDraft } & SendsKeptApart,
): Promise<{ draft: ThreadDraft; error?: unknown }> {
  const { result, error } = await readThenWrite<{ draft: ThreadDraft; adopted?: PendingSend }>(
    async (store, read) => {
      const record = await getRecord(store, key);
      const holds = held.text !== '' || held.attachments.length > 0;
      const draft = holds ? appendHeld(toDraft(record), held) : toDraft(record);
      const stored = record?.pendingSend;
      const kept = keptSend(stored, sends.release);
      const inTab = fitsRecord(keptSend(sends.tab?.read(), sends.release));
      // The record keeps one send: the tab's could be a later session's, and taking its place would lose the kept text.
      const pendingSend = kept ?? inTab;
      read({ draft });
      if (holds || pendingSend?.id !== stored?.id) await putDraft(store, key, draft, pendingSend);
      return { draft, adopted: inTab && pendingSend?.id === inTab.id ? inTab : undefined };
    },
    ({ adopted }) => {
      if (adopted) sends.tab?.release(adopted.id);
      releaseFromTab(sends);
    },
  );
  return { draft: result.draft, error };
}

/**
 * Moves `key`'s pending send, or the tab's when the record does not hold one, into the text before `draft`'s and
 * saves that in one step. Only the send with `id` moves when one is named, and never one `release` names, whose text
 * `draft` already holds. `fallback` comes back when neither holds a send. A send `landed` says the server holds is let
 * go of instead. Resolves the send found, with the draft it made or whether it landed.
 */
export async function takePendingSend(
  key: string,
  draft: ThreadDraft,
  {
    id,
    fallback,
    landed,
    ...sends
  }: { id?: string; fallback?: PendingSend; landed?: (send: PendingSend) => boolean } & SendsKeptApart,
): Promise<{ send?: PendingSend; draft?: ThreadDraft; landed?: boolean; error?: unknown }> {
  const { result, error } = await readThenWrite<{ send?: PendingSend; draft?: ThreadDraft; landed?: boolean }>(
    async (store, read) => {
      const record = await getRecord(store, key);
      const stored = keptSend(record?.pendingSend, sends.release);
      const named = (send: PendingSend | undefined) =>
        send && (id === undefined || send.id === id) ? send : undefined;
      const send = named(stored) ?? named(keptSend(sends.tab?.read(), sends.release)) ?? fallback;
      if (!send) return {};
      if (landed?.(send)) {
        read({ send, landed: true });
        if (stored?.id === send.id) await putDraft(store, key, toDraft(record), undefined);
        return { send, landed: true };
      }
      const given = { ...draft, text: withGivenBack(draft.text, send.text) };
      read({ send, draft: given });
      await putDraft(store, key, given, stored?.id === send.id ? undefined : stored);
      return { send, draft: given };
    },
    ({ send }) => {
      if (send) sends.tab?.release(send.id);
      releaseFromTab(sends);
    },
  );
  return { ...result, error };
}

/** Lets go of `key`'s pending send `id`, a send that landed. */
export function dropPendingSend(key: string, id: string): Promise<void> {
  return transaction(async store => {
    const record = await getRecord(store, key);
    if (record?.pendingSend?.id === id) await putDraft(store, key, toDraft(record), undefined);
  });
}

/** Saves `draft` with `pendingSend` beside it; a record with neither text, attachments nor a pending send goes. */
async function putDraft(
  store: DraftStore,
  key: string,
  draft: ThreadDraft,
  pendingSend: PendingSend | undefined,
): Promise<void> {
  if (!draft.text && draft.attachments.length === 0 && !pendingSend) {
    await store.delete(key);
    return;
  }
  if (draft.text.length > MAX_LENGTH || (pendingSend?.text.length ?? 0) > MAX_LENGTH) {
    throw new DraftLimitError('Draft text exceeds 50,000 characters.');
  }
  if (draft.attachments.length > 20) throw new DraftLimitError('Drafts can save at most 20 attachments.');
  const record: DraftRecord = {
    key,
    text: draft.text,
    updatedAt: Date.now(),
    ...(pendingSend ? { pendingSend } : {}),
    attachments: draft.attachments.map(attachment => ({
      ...attachment,
      fileName: attachment.file.name,
      lastModified: attachment.file.lastModified,
    })),
  };
  let bytes = byteSize(record);
  if (bytes > MAX_DRAFT_BYTES) throw new DraftLimitError('Draft exceeds the 10 MB local storage limit.');
  record.bytes = bytes;
  let count = 1;
  // Index keys contain only timestamps and byte counts, not cloned attachment blobs.
  let cursor = await store.index('retention').openKeyCursor(undefined, 'prev');
  while (cursor) {
    if (cursor.primaryKey !== key) {
      const [updatedAt, size] = cursor.key;
      if (!isFresh(updatedAt) || count >= MAX_DRAFTS || bytes + size > MAX_TOTAL_BYTES) {
        await store.delete(cursor.primaryKey);
      } else {
        bytes += size;
        count++;
      }
    }
    cursor = await cursor.continue();
  }
  await store.put(record);
}

export function clearUserThreadDrafts(scope: string): Promise<void> {
  return transaction(async store => {
    for (const key of await store.getAllKeys()) {
      if (getDraftUserScope(key) === scope) await store.delete(key);
    }
  });
}

/** Saves `draft` under `key`, keeping the record's pending send unless `release` names it. */
export function writeThreadDraft(key: string, draft: ThreadDraft, sends: SendsKeptApart = {}): Promise<void> {
  return transaction(
    async store => {
      const record = await getRecord(store, key);
      await putDraft(store, key, draft, keptSend(record?.pendingSend, sends.release));
    },
    () => releaseFromTab(sends),
  );
}

/** Saves `draft` under `to` with the pending send `from` held, unless `release` names it, and deletes `from`. */
export function moveThreadDraft(
  from: string,
  to: string,
  draft: ThreadDraft,
  sends: SendsKeptApart = {},
): Promise<void> {
  return transaction(
    async store => {
      const record = await getRecord(store, from);
      await store.delete(from);
      await putDraft(store, to, draft, keptSend(record?.pendingSend, sends.release));
    },
    () => releaseFromTab(sends),
  );
}
