import type { SetStateAction } from 'react';
import {
  clearUserThreadDrafts,
  DraftLimitError,
  dropPendingSend,
  getDraftUserScope,
  moveThreadDraft,
  openThreadDraft,
  takePendingSend,
  withGivenBack,
  writeThreadDraft,
} from './thread-draft-storage';
import type { PendingSend, TabPendingSend, ThreadDraft } from './thread-draft-storage';

export interface DraftStatus {
  restoring: boolean;
  saving: boolean;
  error?: string;
}
interface Snapshot {
  draft: ThreadDraft;
  status: DraftStatus;
}

const EMPTY_DRAFT: ThreadDraft = { text: '', attachments: [] };
const saveError = (error: unknown) =>
  error instanceof DraftLimitError ? error.message : 'Draft could not be saved locally.';
const logoutListeners = new Set<(scope: string) => void>();

export function clearDraftsOnLogout(scope: string) {
  logoutListeners.forEach(listener => listener(scope));
  return clearUserThreadDrafts(scope);
}

export function createThreadDraftState(initialKey?: string, sharedTab?: TabPendingSend) {
  let storageKey = initialKey;
  let snapshot: Snapshot = { draft: EMPTY_DRAFT, status: { restoring: initialKey !== undefined, saving: false } };
  let loading: Promise<void> | undefined;
  let stopped = false;
  // A stopped controller no longer reads the tab, whose send may belong to a session opened since.
  const tab: TabPendingSend | undefined = sharedTab && {
    read: () => (stopped ? undefined : sharedTab.read()),
    release: id => sharedTab.release(id),
  };
  // A record this controller could not read may still hold text, so nothing it holds may replace it.
  let unread = false;
  let dirty = false;
  let revision = 0;
  // Sends whose text this draft holds, or that landed, while storage or the tab may still keep them apart. Every save
  // names them, so one that failed is made good by the next.
  const unreleased = new Set<string>();
  // Sends this controller gave back or saw land, so it never gives one back again.
  const handled = new Set<string>();
  // A save that landed let go of the sends it named.
  const settle = (released: readonly string[]) => released.forEach(id => unreleased.delete(id));
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const waiting: SetStateAction<ThreadDraft>[] = [];
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const cancelTimers = () => {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = maxWaitTimer = undefined;
  };
  const save = (operation: Promise<void>, released: readonly string[] = []) => {
    const savingRevision = ++revision;
    snapshot = { ...snapshot, status: { ...snapshot.status, saving: true } };
    notify();
    const finish = (error?: string) => {
      if (stopped || revision !== savingRevision) return;
      snapshot = { ...snapshot, status: { restoring: false, saving: dirty, error } };
      notify();
    };
    return operation.then(
      () => {
        if (!stopped) settle(released);
        finish();
      },
      error => finish(saveError(error)),
    );
  };
  const writeNow = (key: string) => {
    cancelTimers();
    dirty = false;
    const released = [...unreleased];
    void save(writeThreadDraft(key, snapshot.draft, { release: released, tab }), released);
  };
  const flush = () => {
    if (dirty && !stopped && storageKey !== undefined) writeNow(storageKey);
    else cancelTimers();
  };
  const flushWhenHidden = () => {
    if (document.visibilityState === 'hidden') flush();
  };
  const watchPage = () => {
    if (typeof document === 'undefined') return;
    document.addEventListener('visibilitychange', flushWhenHidden);
    window.addEventListener('pagehide', flush);
  };
  const forget = (scope: string) => {
    if (storageKey === undefined || getDraftUserScope(storageKey) !== scope) return;
    stopped = true;
    dirty = false;
    waiting.length = 0;
    cancelTimers();
    snapshot = { draft: EMPTY_DRAFT, status: { restoring: false, saving: false } };
    notify();
  };
  const updateDraft = (value: SetStateAction<ThreadDraft>) => {
    if (stopped) return;
    if (snapshot.status.restoring) {
      waiting.push(value);
      return;
    }
    const previous = snapshot.draft;
    const next = typeof value === 'function' ? value(previous) : value;
    if (next.text === previous.text && next.attachments === previous.attachments) return;
    dirty = storageKey !== undefined && !unread;
    snapshot = { draft: next, status: { ...snapshot.status, saving: dirty } };
    notify();
    if (!dirty) return;
    // File changes and submission clears should not wait for the typing debounce.
    if (!next.text || next.attachments !== previous.attachments || listeners.size === 0) {
      flush();
    } else {
      clearTimeout(debounceTimer);
      debounceTimer = setTimeout(flush, 300);
      maxWaitTimer ??= setTimeout(flush, 1000);
    }
  };
  const giveBack = (text: string) =>
    updateDraft(previous => ({ ...previous, text: withGivenBack(previous.text, text) }));
  /**
   * Shows what storage gave back, then the edits made while waiting for it. `error` is why it could not be saved;
   * without one, `landed` runs.
   */
  const restore = async (reading: Promise<{ draft: ThreadDraft; error?: unknown }>, landed: () => void) => {
    try {
      const { draft, error } = await reading;
      if (stopped) return;
      if (error === undefined) landed();
      // Text storage turned down stays due a save, so leaving the page retries it; past a limit it waits for an edit.
      dirty = error !== undefined && !(error instanceof DraftLimitError);
      snapshot = {
        draft,
        status: { restoring: false, saving: dirty, error: error === undefined ? undefined : saveError(error) },
      };
    } catch {
      if (stopped) return;
      unread = true;
      snapshot = {
        ...snapshot,
        status: { restoring: false, saving: false, error: 'Draft could not be restored locally.' },
      };
    }
    notify();
    waiting.splice(0).forEach(updateDraft);
  };
  // The first storage step on `key` also moves the tab's send into the record, unless this draft holds its text.
  const open = (key: string, held: ThreadDraft) => {
    const released = [...unreleased];
    return restore(openThreadDraft(key, { held, release: released, tab }), () => settle(released));
  };
  const load = async () => {
    if (storageKey !== undefined) await open(storageKey, EMPTY_DRAFT);
  };
  return {
    updateDraft,
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      if (listeners.size === 1) {
        logoutListeners.add(forget);
        if (storageKey !== undefined) watchPage();
      }
      loading ??= load();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) {
          flush();
          logoutListeners.delete(forget);
          if (typeof document !== 'undefined') {
            document.removeEventListener('visibilitychange', flushWhenHidden);
            window.removeEventListener('pagehide', flush);
          }
        }
      };
    },
    async move(to: string) {
      if (snapshot.status.restoring) await loading;
      if (stopped || unread || storageKey === undefined || storageKey === to) return;
      cancelTimers();
      dirty = false;
      const from = storageKey;
      storageKey = to;
      // Enqueue the move before returning so a new controller restores after it.
      const released = [...unreleased];
      await save(moveThreadDraft(from, to, snapshot.draft, { release: released, tab }), released);
    },
    /**
     * Starts saving a controller made without a key under `key`. Text held so far goes after the draft saved there
     * and is written in the same storage step as the tab's pending send, so a composer reopened on the key meanwhile
     * reads both. With nothing to change this only reads, as a mount does. Edits made meanwhile wait for it. Does
     * nothing once the controller has a key.
     */
    async persistUnder(key: string) {
      if (storageKey !== undefined) return;
      storageKey = key;
      if (listeners.size > 0) watchPage();
      const held = snapshot.draft;
      snapshot = { ...snapshot, status: { ...snapshot.status, restoring: true } };
      notify();
      loading = open(key, held);
      await loading;
    },
    /**
     * Puts a send that may not have landed back before the draft, at most once per send: the one with `send`'s id,
     * or with no `send`, whichever one storage or the tab holds. A send `landed` says the server holds is let go of
     * instead. With a key, the record lets go of the send in the step that saves its text, so it resolves once
     * storage holds that text or turned it down. Resolves whether a send came back.
     */
    async takePendingSend(send?: PendingSend, landed?: (send: PendingSend) => boolean) {
      // Saving before the saved draft is read would replace it with the updates queued behind that read.
      if (snapshot.status.restoring) await (loading ??= load());
      if (stopped || (send && handled.has(send.id))) return false;
      // Without a record to move it in, the tab's copy stays the saved one until a storage step holds the text.
      const inMemory = () => {
        const given = send ?? tab?.read();
        if (!given || handled.has(given.id)) return false;
        handled.add(given.id);
        if (landed?.(given)) {
          tab?.release(given.id);
          return false;
        }
        unreleased.add(given.id);
        giveBack(given.text);
        return true;
      };
      if (storageKey === undefined || unread) return inMemory();
      const before = snapshot.draft;
      const released = [...unreleased];
      // The step saves the draft as it is now, so a debounced write must not land after it without the send.
      const hadEdits = dirty;
      cancelTimers();
      dirty = false;
      // A send storage no longer keeps apart, as another tab took it or retention dropped the record, still comes back
      // to a composer someone sees. One no longer shown leaves it to the composer that took it, as writing its own
      // older draft would undo that one's.
      const fallback = send && listeners.size > 0 ? send : undefined;
      let taken: Awaited<ReturnType<typeof takePendingSend>>;
      try {
        taken = await takePendingSend(storageKey, before, { id: send?.id, fallback, landed, release: released, tab });
      } catch {
        // Storage could not be read, so it cannot tell whether the send is still due; its text must not be lost.
        dirty = hadEdits;
        return !stopped && inMemory();
      }
      if (stopped) return false;
      const { send: found, draft: saved, error } = taken;
      if (found) handled.add(found.id);
      if (!found || !saved) {
        // A landed send storage could not let go of goes with the next save.
        if (found && error !== undefined) unreleased.add(found.id);
        if (hadEdits) {
          dirty = true;
          flush();
        }
        return false;
      }
      if (error === undefined) {
        settle(released);
      } else {
        unreleased.add(found.id);
        dirty = !(error instanceof DraftLimitError);
      }
      const status = { restoring: false, saving: dirty, error: error === undefined ? undefined : saveError(error) };
      if (snapshot.draft === before) {
        snapshot = { draft: saved, status };
        notify();
      } else {
        // Edits made during the step are not in what it saved, so they go after the send and save again.
        snapshot = { ...snapshot, status };
        giveBack(found.text);
      }
      return true;
    },
    /** Lets go of the send `id`, which landed, wherever it is kept apart. */
    async dropPendingSend(id: string) {
      handled.add(id);
      tab?.release(id);
      if (snapshot.status.restoring) await (loading ??= load());
      if (stopped || unread || storageKey === undefined) return;
      // Named by every save until one lets go of it, so a drop storage turned down still happens.
      unreleased.add(id);
      await save(dropPendingSend(storageKey, id), [id]);
    },
    /**
     * The composer's text went out, so the sends given back into it went with it. Without a record to save the text
     * in, the tab's copy is the only one and goes now; with one, a save lets go of them in the step that commits.
     */
    async markDraftSent() {
      if (stopped || unreleased.size === 0) return;
      if (storageKey === undefined || unread) {
        unreleased.forEach(id => tab?.release(id));
        return;
      }
      if (snapshot.status.restoring) await loading;
      if (stopped) return;
      cancelTimers();
      dirty = false;
      const released = [...unreleased];
      await save(writeThreadDraft(storageKey, snapshot.draft, { release: released, tab }), released);
    },
  };
}
