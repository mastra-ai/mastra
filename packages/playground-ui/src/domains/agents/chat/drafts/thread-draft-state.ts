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
  let loading: Promise<boolean> | undefined;
  let stopped = false;
  // A record this controller could not read may still hold text, so nothing it holds may replace it.
  let unread = false;
  let dirty = false;
  let revision = 0;
  let debounceTimer: ReturnType<typeof setTimeout> | undefined;
  let maxWaitTimer: ReturnType<typeof setTimeout> | undefined;
  const waiting: SetStateAction<ThreadDraft>[] = [];
  // saveNow without a key waits here for persistUnder's write, so it never settles if no key comes.
  let settleKeyedWrite: (saved: boolean) => void = () => {};
  const keyedWrite = new Promise<boolean>(resolve => {
    settleKeyedWrite = resolve;
  });
  const listeners = new Set<() => void>();
  const notify = () => listeners.forEach(listener => listener());
  const cancelTimers = () => {
    clearTimeout(debounceTimer);
    clearTimeout(maxWaitTimer);
    debounceTimer = maxWaitTimer = undefined;
  };
  const save = (operation: Promise<void>) => {
    const savingRevision = ++revision;
    snapshot = { ...snapshot, status: { ...snapshot.status, saving: true } };
    notify();
    const finish = (error?: string) => {
      if (stopped || revision !== savingRevision) return;
      snapshot = { ...snapshot, status: { restoring: false, saving: dirty, error } };
      notify();
    };
    return operation.then(
      () => finish(),
      error => finish(saveError(error)),
    );
  };
  const writeNow = (key: string) => {
    cancelTimers();
    dirty = false;
    const written = writeThreadDraft(key, snapshot.draft);
    void save(written);
    return written.then(
      () => true,
      () => false,
    );
  };
  const flush = () => {
    cancelTimers();
    if (!dirty || stopped || storageKey === undefined) return;
    dirty = false;
    void save(writeThreadDraft(storageKey, snapshot.draft));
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
  /**
   * Shows what storage gave back, then the edits made while waiting for it. `error` is why it could not be saved.
   * Resolves whether the read landed.
   */
  const restore = async (reading: Promise<{ draft: ThreadDraft; error?: unknown }>) => {
    try {
      const { draft, error } = await reading;
      if (stopped) return false;
      // Text storage turned down stays due a save, so leaving the page retries it; past a limit it waits for an edit.
      dirty = error !== undefined && !(error instanceof DraftLimitError);
      snapshot = {
        draft,
        status: { restoring: false, saving: dirty, error: error === undefined ? undefined : saveError(error) },
      };
    } catch {
      if (stopped) return false;
      unread = true;
      snapshot = {
        ...snapshot,
        status: { restoring: false, saving: false, error: 'Draft could not be restored locally.' },
      };
    }
    notify();
    waiting.splice(0).forEach(updateDraft);
    return !unread;
  };
  const load = async () => storageKey !== undefined && restore(readThreadDraft(storageKey).then(draft => ({ draft })));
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
     * held this only reads, as a mount does. Edits made meanwhile wait for it. Resolves whether this browser now
     * holds what was held. Does nothing once the controller has a key.
     */
    async persistUnder(key: string) {
      if (storageKey !== undefined) return false;
      storageKey = key;
      if (listeners.size > 0) watchPage();
      const held = snapshot.draft;
      snapshot = { ...snapshot, status: { ...snapshot.status, restoring: true } };
      notify();
      let written: boolean;
      if (held.text || held.attachments.length > 0) {
        const appending = appendThreadDraft(key, held);
        loading = restore(appending);
        written = (await loading) && (await appending).error === undefined;
      } else {
        // Writing the read back could undo a save or a clear another composer made meanwhile.
        loading = load();
        written = await loading;
      }
      settleKeyedWrite(written);
      return written;
    },
    /**
     * Writes the draft now rather than after the typing pause. Resolves whether this browser now holds it.
     * Without a key it waits for `persistUnder` to give one.
     */
    async saveNow() {
      if (storageKey === undefined) return keyedWrite;
      // Writing before the saved draft is read would replace it with the updates queued behind that read.
      if (snapshot.status.restoring) await (loading ??= load());
      if (stopped || unread) return false;
      return writeNow(storageKey);
    },
  };
}
