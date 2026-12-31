import { createLocalStorageStore, useLocalStorageStore } from '@/hooks/use-local-storage-store';

/** Pinned session ids kept in the browser under a host-chosen key. */
export function createPinnedSessionsStore(key: string) {
  const store = createLocalStorageStore<ReadonlySet<string>>({
    key,
    defaultValue: new Set(),
    parse: stored => {
      if (!Array.isArray(stored)) throw new Error('Stored pinned sessions are not a list');
      return new Set(stored.filter((id): id is string => typeof id === 'string'));
    },
    toJSON: sessions => [...sessions],
  });
  return {
    usePinned: (): ReadonlySet<string> => useLocalStorageStore(store),
    read: (): ReadonlySet<string> => store.read(),
    update: (update: (pinned: ReadonlySet<string>) => ReadonlySet<string>) => store.write(update(store.read())),
    setPinned: (sessionId: string, pinned: boolean) => {
      const next = new Set(store.read());
      if (pinned) next.add(sessionId);
      else next.delete(sessionId);
      store.write(next);
    },
  };
}

export type PinnedSessionsStore = ReturnType<typeof createPinnedSessionsStore>;
