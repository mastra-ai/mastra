import { MAX_ACTIVITY_RUNS } from '@internal/factory-contract';
import type { Factory, SessionActivityResponse, WorkItemActivityResponse } from '@mastra/client-js';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import type { UseQueryOptions } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { FEED_STALE_TIME } from './stale-time';
import { useSessionActivityQuery } from './use-board-activity';

const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * HOUR_MS;

/** How far back an activity read goes: a week serves the day and week views, a month the month view. */
export type WorkItemActivityDepth = 'week' | 'month';
const ACTIVITY_DAYS: Record<WorkItemActivityDepth, number> = { week: 7, month: 30 };

/** Card and run activity over the last `depth`, shared with the route loader. */
export function workItemActivityQueryOptions(
  factory: Factory,
  depth: WorkItemActivityDepth,
): UseQueryOptions<
  WorkItemActivityResponse,
  Error,
  WorkItemActivityResponse,
  ReturnType<typeof factoryKeys.workItemActivity>
> {
  return queryOptions({
    queryKey: factoryKeys.workItemActivity(factory.factoryProjectId, depth),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: () => {
      // From the hour, so the address repeats and the browser can revalidate it; the band drops what falls before its own start.
      const since = Math.floor((Date.now() - ACTIVITY_DAYS[depth] * DAY_MS) / HOUR_MS) * HOUR_MS;
      return factory.activity(since);
    },
    staleTime: FEED_STALE_TIME,
    refetchOnWindowFocus: true,
  });
}

/** When the project's automated runs started, newest first, and how far back that list is whole. */
export interface RunStarts {
  /** When each run started, in milliseconds since the epoch. */
  starts: readonly number[];
  /** Every run that started after this instant is listed; one before it may be missing. */
  completeAfter: number;
}

/** The most events the audit route answers in one page. */
const RUN_STARTS_PAGE_SIZE = 200;
const MAX_RUN_STARTS_PAGES = Math.ceil(MAX_ACTIVITY_RUNS / RUN_STARTS_PAGE_SIZE);

/** Compatibility with servers that only return card times in the activity response. */
export function runStartsQueryOptions(
  factory: Factory | undefined,
  depth: WorkItemActivityDepth,
): UseQueryOptions<RunStarts, Error, RunStarts, ReturnType<typeof factoryKeys.audit>> {
  return queryOptions({
    queryKey: factoryKeys.audit(factory?.factoryProjectId, 'run-starts', depth),
    queryFn: factory
      ? async ({ signal }): Promise<RunStarts> => {
          const from = Date.now() - ACTIVITY_DAYS[depth] * DAY_MS;
          const starts: number[] = [];
          let before: string | undefined;
          for (let page = 1; ; page += 1) {
            const { events, nextCursor } = await factory.auditEvents(
              { actions: ['factory.run.started'], before, limit: RUN_STARTS_PAGE_SIZE },
              { signal },
            );
            starts.push(...events.map(event => Date.parse(event.occurredAt)));
            const oldest = events.at(-1);
            if (!nextCursor || !oldest) return { starts, completeAfter: Number.NEGATIVE_INFINITY };
            const oldestAt = Date.parse(oldest.occurredAt);
            if (oldestAt < from || page === MAX_RUN_STARTS_PAGES) return { starts, completeAfter: oldestAt };
            before = nextCursor;
          }
        }
      : skipToken,
    staleTime: 60_000,
  });
}

/** What the activity band counts over the last week or month. */
export interface FactoryActivity {
  /**
   * When cards were created and completed. While the depth asked for loads, the other depth's
   * answer stands in, so a band stays up when its period changes.
   */
  cardTimes: WorkItemActivityResponse;
  /** When automated runs started; none until they are read. */
  runStarts: RunStarts;
  /** Whether the run starts are still loading, failed, or read. */
  runsStatus: 'pending' | 'error' | 'success';
  /** How many cards have a session working now, and how many wait on a person. */
  live: SessionActivityResponse['cards'];
  /** When the newest of these reads answered: the instant the band counts up to. */
  asOf: number;
}

const NO_CARD_TIMES: WorkItemActivityResponse = { total: 0, createdAt: [], doneAt: [] };
const NO_RUN_STARTS: RunStarts = { starts: [], completeAfter: Number.NEGATIVE_INFINITY };
const NO_LIVE_CARDS: SessionActivityResponse['cards'] = { working: 0, waiting: 0 };

function useActivityRuns(
  factory: Factory,
  depth: WorkItemActivityDepth,
  { total, runStarts }: WorkItemActivityResponse,
  asOf: number,
): Pick<FactoryActivity, 'runStarts' | 'runsStatus' | 'asOf'> {
  const needsAudit = total > 0 && runStarts === undefined;
  const audit = useQuery(runStartsQueryOptions(needsAudit ? factory : undefined, depth));
  if (runStarts === undefined) {
    return {
      runStarts: audit.data ?? NO_RUN_STARTS,
      runsStatus: audit.status,
      asOf: Math.max(asOf, audit.dataUpdatedAt),
    };
  }
  if (runStarts === null) return { runStarts: NO_RUN_STARTS, runsStatus: 'error', asOf };
  return {
    runStarts: { starts: runStarts.starts, completeAfter: runStarts.completeAfter ?? Number.NEGATIVE_INFINITY },
    runsStatus: 'success',
    asOf,
  };
}

/**
 * When cards came in and shipped, when runs started, and what runs now, over the last `depth`. A server
 * too old to count cards answers 404, and `cardTimes` then holds none.
 */
export function useFactoryActivity(factoryProjectId: string, depth: WorkItemActivityDepth): FactoryActivity {
  const factory = useFactory(factoryProjectId);
  const week = useQuery({ ...workItemActivityQueryOptions(factory, 'week'), enabled: depth === 'week' });
  const month = useQuery({ ...workItemActivityQueryOptions(factory, 'month'), enabled: depth === 'month' });
  // The month's instants contain the week's, and the week's show the last seven days of a month still loading.
  const [asked, other] = depth === 'month' ? [month, week] : [week, month];
  const shown = asked.data ? asked : other;
  const cardTimes = shown.data ?? NO_CARD_TIMES;
  const runs = useActivityRuns(factory, depth, cardTimes, shown.dataUpdatedAt);
  const showLive = cardTimes.total > 0 && cardTimes.supportsSessionActivity !== false;
  const live = useSessionActivityQuery(showLive ? factoryProjectId : undefined).data?.cards;
  return {
    cardTimes,
    ...runs,
    live: live ?? NO_LIVE_CARDS,
  };
}
