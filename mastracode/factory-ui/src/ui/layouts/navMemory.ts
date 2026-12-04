import { useLastKnown } from '@mastra/playground-ui/hooks/use-last-known';

/**
 * What the sidebar showed last time, per Factory, so the boot shell and the sidebar's loading states draw the nav the
 * app will settle on (`useLastKnown`). The sidebar writes each value once its data loads; the boot shell only reads.
 */
export const navMemoryKeys = {
  /** The Factory the app last showed, for routes that name none yet (`/`). */
  lastFactory: 'factory:nav:lastFactory',
  boards: (factoryId: string) => `factory:${factoryId}:nav:boards`,
  canCreateBoard: (factoryId: string) => `factory:${factoryId}:nav:canCreateBoard`,
  hasRepositories: (factoryId: string) => `factory:${factoryId}:nav:hasRepositories`,
  sessionsShown: (factoryId: string) => `factory:${factoryId}:nav:sessionsShown`,
};

export const isStoredBoolean = (stored: unknown): stored is boolean => typeof stored === 'boolean';
export const isStoredCount = (stored: unknown): stored is number => Number.isInteger(stored) && (stored as number) >= 0;
const isStoredId = (stored: unknown): stored is string => typeof stored === 'string' && stored.length > 0;

/** Remembers the Factory on screen, for the next boot on a route that names none. */
export function useRememberFactory(factoryId: string | undefined) {
  useLastKnown(navMemoryKeys.lastFactory, factoryId, isStoredId);
}

/** The Factory the app last showed, or undefined on a first visit. */
export function useLastFactory(): string | undefined {
  return useLastKnown(navMemoryKeys.lastFactory, undefined, isStoredId);
}

/** How many boards the Factory's nav listed: the count once `boards` is known, else last time's. */
export function useLastKnownBoardCount(factoryId: string | undefined, boards: number | undefined) {
  return useLastKnown(navMemoryKeys.boards(factoryId ?? ''), factoryId ? boards : undefined, isStoredCount);
}

/** Whether the Factory has repositories: the answer once `known`, else last time's. */
export function useLastKnownHasRepositories(factoryId: string | undefined, known: boolean | undefined) {
  return useLastKnown(navMemoryKeys.hasRepositories(factoryId ?? ''), factoryId ? known : undefined, isStoredBoolean);
}

/** Whether the viewer may add a board to the Factory: the answer once `known`, else last time's. */
export function useLastKnownCanCreateBoard(factoryId: string | undefined, known: boolean | undefined) {
  return useLastKnown(navMemoryKeys.canCreateBoard(factoryId ?? ''), factoryId ? known : undefined, isStoredBoolean);
}

/** Skeleton rows for the boards while they load: last time's count, or two; an empty list's note takes one. */
export function boardLoadingRows(lastCount: number | undefined) {
  return Math.max(1, lastCount ?? 2);
}
