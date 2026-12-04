import type { SessionRowStatus } from '@internal/factory-contract';
import type { Factory, SessionActivityResponse, WireAuditPage } from '@mastra/client-js';
import { skipToken, useQuery } from '@tanstack/react-query';
import type { QueryKey, UseQueryOptions, UseQueryResult } from '@tanstack/react-query';
import { useMemo } from 'react';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { FEED_STALE_TIME } from './stale-time';

// The audit route cannot filter by time, so an unbounded read replays the project's whole history on every mount.
// A card older than the window keeps the creator its own metadata carries.
const MAX_ACTIVITY_PAGES = 3;

/**
 * The read behind `useRecentAuditEvents`, also used to load it ahead of a page: the project's latest
 * audit events, at most three pages of `limit`, with the profile of every actor among them and among `actorIds`.
 */
export function recentAuditEventsQueryOptions(
  factory: Factory | undefined,
  group: string,
  limit: number,
  actorIds: readonly string[] = [],
): UseQueryOptions<WireAuditPage, Error, WireAuditPage, QueryKey> {
  return {
    queryKey: factoryKeys.audit(factory?.factoryProjectId, `${group}:recent:${limit}`, actorIds.toSorted().join(',')),
    queryFn: factory
      ? // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
        async () => {
          const events: WireAuditPage['events'] = [];
          const actors: WireAuditPage['actors'] = {};
          let before: string | undefined;
          for (let fetched = 0; fetched < MAX_ACTIVITY_PAGES; fetched += 1) {
            const page = await factory.auditEvents({ actorIds: [...actorIds], before, limit });
            events.push(...page.events);
            for (const [actorId, actor] of Object.entries(page.actors)) actors[actorId] ??= actor;
            if (page.nextCursor === undefined) break;
            if (page.nextCursor === before) throw new Error('Audit pagination cursor did not advance');
            before = page.nextCursor;
          }
          return { events, actors };
        }
      : skipToken,
    staleTime: 15_000,
  };
}

/** The project's latest audit events, at most three pages of `limit`, with the profiles of `actorIds`. */
export function useRecentAuditEvents(
  factoryProjectId: string | undefined,
  group: string,
  limit: number,
  actorIds: readonly string[] = [],
): UseQueryResult<WireAuditPage> {
  return useQuery(recentAuditEventsQueryOptions(useFactory(factoryProjectId), group, limit, actorIds));
}

/** The board's recent activity: who filed and moved its cards, with a profile for each of `actorIds`. */
export function boardActivityQueryOptions(factory: Factory | undefined, board: string, actorIds: readonly string[]) {
  return recentAuditEventsQueryOptions(factory, `board-${board}-activity`, 200, actorIds);
}

/**
 * The board's recent activity. `actorIds` are the people the board's filters name; while they are unknown
 * (`undefined`) nothing is read, since the activity is keyed by them and would download twice.
 */
export function useBoardActivity(
  factoryProjectId: string | undefined,
  board: string,
  actorIds: readonly string[] | undefined,
): UseQueryResult<WireAuditPage> {
  return useQuery({
    ...boardActivityQueryOptions(useFactory(factoryProjectId), board, actorIds ?? []),
    enabled: actorIds !== undefined,
  });
}

export function sessionActivityQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<SessionActivityResponse, Error, SessionActivityResponse, QueryKey> {
  return {
    queryKey: factoryKeys.sessionActivity(factory?.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.sessionActivity() : skipToken,
    staleTime: FEED_STALE_TIME,
    refetchOnWindowFocus: true,
  };
}

export function useSessionActivityQuery(factoryProjectId: string | undefined): UseQueryResult<SessionActivityResponse> {
  return useQuery(sessionActivityQueryOptions(useFactory(factoryProjectId)));
}

type SessionActivityStatus = SessionActivityResponse['cardStatuses'][string];
const MARKER_BY_ACTIVITY: Record<SessionActivityStatus, SessionRowStatus | undefined> = {
  waiting: 'ready',
  working: 'working',
  initializing: 'initializing',
  idle: undefined,
  done: undefined,
};

export interface CardSessions {
  /** Each card's marker, by card id: the status its row in the sidebar shows. */
  statuses: ReadonlyMap<string, SessionRowStatus>;
  /** The cards one of whose sessions is coming up, running, or parked on a person. */
  held: ReadonlySet<string>;
  /** Whether the last read of them answered: until then, a card missing from `held` may still be held. */
  current: boolean;
}

export function useCardSessions(factoryProjectId: string | undefined): CardSessions {
  const { data: activity, isSuccess: current } = useSessionActivityQuery(factoryProjectId);
  return useMemo(
    () => ({
      statuses: new Map(
        Object.entries(activity?.cardStatuses ?? {}).flatMap(([cardId, status]) => {
          const marker = MARKER_BY_ACTIVITY[status];
          return marker === undefined ? [] : [[cardId, marker] as const];
        }),
      ),
      held: new Set(activity?.sessionHeldCardIds),
      current,
    }),
    [activity, current],
  );
}
