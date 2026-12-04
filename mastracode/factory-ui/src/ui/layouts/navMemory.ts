import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';

/**
 * What the sidebar showed last time, per Factory, so the boot shell and the sidebar's loading states draw the nav the
 * app will settle on (`useLastKnown`): a reload looks the same from the first frame. The sidebar writes each value
 * once its data loads; the boot shell only reads. Skeletons are left for a first visit, with nothing remembered.
 */
export const navMemoryKeys = {
  /** The Factory the app last showed, for routes that name none yet (`/`). */
  lastFactory: 'factory:nav:lastFactory',
  /** The signed-in account in the sidebar footer. */
  account: 'factory:nav:account',
  factoryName: (factoryId: string) => `factory:${factoryId}:nav:name`,
  boards: (factoryId: string) => `factory:${factoryId}:nav:boards`,
  canCreateBoard: (factoryId: string) => `factory:${factoryId}:nav:canCreateBoard`,
  hasRepositories: (factoryId: string) => `factory:${factoryId}:nav:hasRepositories`,
  hasKnowledge: (factoryId: string) => `factory:${factoryId}:nav:hasKnowledge`,
  sessionsShown: (factoryId: string) => `factory:${factoryId}:nav:sessionsShown`,
};

/** A board as the nav lists it: just what its row needs. */
export type RememberedBoard = { id: string; title: string };

/** The footer's account: its name and avatar, or `null` when nobody is signed in (the row reads Settings). */
export type RememberedAccount = { name: string; avatarUrl?: string } | null;

export const isStoredBoolean = (stored: unknown): stored is boolean => typeof stored === 'boolean';
const isStoredString = (stored: unknown): stored is string => typeof stored === 'string' && stored.length > 0;
const isStoredBoards = (stored: unknown): stored is RememberedBoard[] =>
  Array.isArray(stored) &&
  stored.every(
    board =>
      typeof board === 'object' &&
      board !== null &&
      typeof (board as RememberedBoard).id === 'string' &&
      typeof (board as RememberedBoard).title === 'string',
  );
const isStoredAccount = (stored: unknown): stored is RememberedAccount =>
  stored === null ||
  (typeof stored === 'object' &&
    typeof (stored as { name?: unknown }).name === 'string' &&
    ['string', 'undefined'].includes(typeof (stored as { avatarUrl?: unknown }).avatarUrl));

/** Remembers the Factory on screen, for the next boot on a route that names none. */
export function useRememberFactory(factoryId: string | undefined) {
  useLastKnown(navMemoryKeys.lastFactory, factoryId, isStoredString);
}

/** The Factory the app last showed, or undefined on a first visit. */
export function useLastFactory(): string | undefined {
  return useLastKnown(navMemoryKeys.lastFactory, undefined, isStoredString);
}

/**
 * The Factory's boards as the nav lists them: `boards` once loaded, else last time's. Pass a stable (memoized) list,
 * since a new one is saved each time it changes.
 */
export function useLastKnownBoards(factoryId: string | undefined, boards: RememberedBoard[] | undefined) {
  return useLastKnown(navMemoryKeys.boards(factoryId ?? ''), factoryId ? boards : undefined, isStoredBoards);
}

/** The Factory's name in the switcher: the name once loaded, else last time's. */
export function useLastKnownFactoryName(factoryId: string | undefined, name: string | undefined) {
  return useLastKnown(navMemoryKeys.factoryName(factoryId ?? ''), factoryId ? name : undefined, isStoredString);
}

/** Whether the Factory has repositories: the answer once `known`, else last time's. */
export function useLastKnownHasRepositories(factoryId: string | undefined, known: boolean | undefined) {
  return useLastKnown(navMemoryKeys.hasRepositories(factoryId ?? ''), factoryId ? known : undefined, isStoredBoolean);
}

/** Whether the viewer may add a board to the Factory: the answer once `known`, else last time's. */
export function useLastKnownCanCreateBoard(factoryId: string | undefined, known: boolean | undefined) {
  return useLastKnown(navMemoryKeys.canCreateBoard(factoryId ?? ''), factoryId ? known : undefined, isStoredBoolean);
}

/** Whether the server offers Knowledge: the answer once `known`, else last time's. */
export function useLastKnownHasKnowledge(factoryId: string | undefined, known: boolean | undefined) {
  return useLastKnown(navMemoryKeys.hasKnowledge(factoryId ?? ''), factoryId ? known : undefined, isStoredBoolean);
}

/**
 * The account in the sidebar footer: `account` once sign-in is checked, else last time's. Pass a stable (memoized)
 * value, since a new one is saved each time it changes.
 */
export function useLastKnownAccount(account: RememberedAccount | undefined) {
  return useLastKnown(navMemoryKeys.account, account, isStoredAccount);
}
