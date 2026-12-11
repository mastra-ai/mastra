import type { SetStateAction } from 'react';
import {
  appendThreadDraft,
  clearUserThreadDrafts,
  DraftLimitError,
  getDraftUserScope,
  readThreadDraft,
  moveThreadDraft,
  writeThreadDraft,
} from './thread-draft-storage';
import type { ThreadDraft } from './thread-draft-storage';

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

export function createThreadDraftState(initialKey?: string) {
  let storageKey = initialKey;
  let snapshot: Snapshot = { draft: EMPTY_DRAFT, status: { restoring: initialKey !== undefined, saving: false } };
  let loading: Promise<void> | undefined;
  let stopped = false;
  // A record this controller could not read may still hold text, so nothing it holds may replace it.
  let unread = false;
  let dirty = false;
  let revision = 0;
  // Counts changes to the draft, so a save that lands tells which of them storage now holds.
  let version = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const waiting: SetStateAction<ThreadDraft>[] = [];
  // Callers of saveNow, in version order, each waiting for storage to hold its version or a later one.
  const savedWaiters: { version: number; resolve: () => void }[] = [];
  const landed = (savedVersion: number) => {
    const later = savedWaiters.findIndex(waiter => waiter.version > savedVersion);
    savedWaiters.splice(0, later === -1 ? savedWaiters.length : later).forEach(waiter => waiter.resolve());
  };
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const cancelTimers = () => {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = maxWaitTimer = undefined;
  };
  const save = (operation: Promise<void>) => {
    const savingRevision = ++revision;
    const savingVersion = version;
    snapshot = { ...snapshot, status: { ...snapshot.status, saving: true } };
    notify();
    const finish = (error?: string) => {
      if (stopped || revision !== savingRevision) return;
      snapshot = { ...snapshot, status: { restoring: false, saving: dirty, error } };
      notify();
    };
    return operation.then(
      () => {
        if (!stopped) landed(savingVersion);
        finish();
      },
      error => finish(saveError(error)),
    );
  };
  const writeNow = (key: string) => {
    cancelTimers();
    dirty = false;
    void save(writeThreadDraft(key, snapshot.draft));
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
      // A write landing during the restore cannot hold this edit, so it must not answer a save made after it.
      version++;
      waiting.push(value);
      return;
    }
    const previous = snapshot.draft;
    const next = typeof value === 'function' ? value(previous) : value;
    if (next.text === previous.text && next.attachments === previous.attachments) return;
    version++;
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
  /**
   * Shows what storage gave back, then the edits made while waiting for it. `error` is why it could not be saved;
   * without one, a `writtenVersion` landed.
   */
  const restore = async (reading: Promise<{ draft: ThreadDraft; error?: unknown }>, writtenVersion?: number) => {
    try {
      const { draft, error } = await reading;
      if (stopped) return;
      if (writtenVersion !== undefined && error === undefined) landed(writtenVersion);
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
  const load = async () => {
    if (storageKey !== undefined) await restore(readThreadDraft(storageKey).then(draft => ({ draft })));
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
      await save(moveThreadDraft(from, to, snapshot.draft));
    },
    /**
     * Starts saving a controller made without a key under `key`. Text held so far goes after the draft saved there
     * and is written in the same storage step, so a composer reopened on the key meanwhile reads both. With nothing
     * held this only reads, as a mount does. Edits made meanwhile wait for it. Does nothing once the controller
     * has a key.
     */
    async persistUnder(key: string) {
      if (storageKey !== undefined) return;
      storageKey = key;
      if (listeners.size > 0) watchPage();
      const held = snapshot.draft;
      snapshot = { ...snapshot, status: { ...snapshot.status, restoring: true } };
      notify();
      // Writing a read back with nothing held could undo a save or a clear another composer made meanwhile.
      loading = held.text || held.attachments.length > 0 ? restore(appendThreadDraft(key, held), version) : load();
      await loading;
    },
    /**
     * Writes the draft now rather than after the typing pause. Resolves once this browser holds the draft as it is
     * now, or a later one, whichever save gets it there. Stays pending while it cannot be saved: without a key, past
     * a limit, after a failed save until a retry lands, or when the saved draft could not be read.
     */
    saveNow() {
      const saved = new Promise<void>(resolve => savedWaiters.push({ version, resolve }));
      void (async () => {
        if (storageKey === undefined) return;
        // Writing before the saved draft is read would replace it with the updates queued behind that read.
        if (snapshot.status.restoring) await (loading ??= load());
        if (!stopped && !unread) writeNow(storageKey);
      })();
      return saved;
    },
  };
}
