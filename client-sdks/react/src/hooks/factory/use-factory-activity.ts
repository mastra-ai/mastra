import { activityBucketStarts, activityStart } from '@internal/factory-contract';
import type { PERIOD_DAYS } from '@internal/factory-contract';
import type { Factory, SessionActivityResponse, WorkItemActivityResponse } from '@mastra/client-js';
import { queryOptions, skipToken, useQuery } from '@tanstack/react-query';
import type { UseQueryOptions } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { useSessionActivityQuery } from './use-board-activity';

export type WorkItemActivityDepth = keyof typeof PERIOD_DAYS;
type ActivitySnapshot = WorkItemActivityResponse & { asOf: number };

// The rolling window changes even when nobody edits the board.
const ACTIVITY_REFRESH_MS = 60_000;

async function readActivity(factory: Factory, depth: WorkItemActivityDepth): Promise<ActivitySnapshot> {
  const asOf = Math.floor(Date.now() / ACTIVITY_REFRESH_MS) * ACTIVITY_REFRESH_MS;
  const buckets = activityBucketStarts(depth, asOf);
  const activity = await factory.activity(activityStart(depth, asOf), { buckets });
  return { ...activity, asOf };
}

/** Card and run activity over the last `depth`, shared with the route loader. */
export function workItemActivityQueryOptions(
  factory: Factory,
  depth: WorkItemActivityDepth,
): UseQueryOptions<ActivitySnapshot, Error, ActivitySnapshot, ReturnType<typeof factoryKeys.workItemActivity>> {
  return queryOptions({
    queryKey: factoryKeys.workItemActivity(factory.factoryProjectId, depth),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: () => readActivity(factory, depth),
    staleTime: ACTIVITY_REFRESH_MS,
    refetchInterval: query => (query.state.status === 'success' ? ACTIVITY_REFRESH_MS : false),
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
const MAX_RUN_STARTS_PAGES = 20;

/** Compatibility with servers that only return card times in the activity response. */
export function runStartsQueryOptions(
  factory: Factory | undefined,
  depth: WorkItemActivityDepth,
): UseQueryOptions<RunStarts, Error, RunStarts, ReturnType<typeof factoryKeys.audit>> {
  return queryOptions({
    queryKey: factoryKeys.audit(factory?.factoryProjectId, 'run-starts', depth),
    queryFn: factory
      ? async ({ signal }): Promise<RunStarts> => {
          const from = activityStart(depth, Date.now());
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
  /** Counts for the requested period, or individual dates from an older host. */
  cardTimes: WorkItemActivityResponse;
  /** A different period may still be cached when this one is loading or failed. */
  periodStatus?: 'pending' | 'error' | 'success';
  /** Individual start times for hosts without grouped activity. */
  runStarts: RunStarts;
  /** Whether the run starts are still loading, failed, or read. */
  runsStatus: 'pending' | 'error' | 'success';
  /** How many cards have a session working now, and how many wait on a person. */
  live: SessionActivityResponse['cards'];
  /** The instant used to compute the period's local boundaries. */
  asOf: number;
}

const NO_CARD_TIMES: WorkItemActivityResponse = { total: 0, createdAt: [], doneAt: [] };
const NO_RUN_STARTS: RunStarts = { starts: [], completeAfter: Number.NEGATIVE_INFINITY };
const NO_LIVE_CARDS: SessionActivityResponse['cards'] = { working: 0, waiting: 0 };

function activityPlaceholder(previous: ActivitySnapshot | undefined): WorkItemActivityResponse {
  if (!previous) return NO_CARD_TIMES;
  return { ...NO_CARD_TIMES, total: previous.total, supportsSessionActivity: previous.supportsSessionActivity };
}

function runStatus(
  period: FactoryActivity['runsStatus'],
  buckets: WorkItemActivityResponse['buckets'],
  audit: FactoryActivity['runsStatus'],
): FactoryActivity['runsStatus'] {
  if (period !== 'success') return period;
  if (!buckets) return audit;
  return buckets.some(bucket => bucket.ran === null) ? 'error' : 'success';
}

/**
 * When cards came in and shipped, when runs started, and what runs now, over the last `depth`. A server
 * too old to count cards answers 404, and `cardTimes` then holds none.
 */
export function useFactoryActivity(factoryProjectId: string, depth: WorkItemActivityDepth): FactoryActivity {
  const factory = useFactory(factoryProjectId);
  const week = useQuery({ ...workItemActivityQueryOptions(factory, 'week'), enabled: depth === 'week' });
  const month = useQuery({ ...workItemActivityQueryOptions(factory, 'month'), enabled: depth === 'month' });
  // Keep the band and its period menu mounted without borrowing counts from another depth.
  const [asked, other] = depth === 'month' ? [month, week] : [week, month];
  const cardTimes = asked.data ?? activityPlaceholder(other.data);
  const periodStatus = asked.data ? 'success' : asked.status;
  const asOf = asked.data?.asOf ?? other.data?.asOf ?? 0;
  const needsAudit = asked.data && asked.data.total > 0 && !asked.data.buckets;
  const audit = useQuery(runStartsQueryOptions(needsAudit ? factory : undefined, depth));
  const showLive = cardTimes.total > 0 && cardTimes.supportsSessionActivity !== false;
  const live = useSessionActivityQuery(showLive ? factoryProjectId : undefined).data?.cards;
  return {
    cardTimes,
    periodStatus,
    runStarts: audit.data ?? NO_RUN_STARTS,
    runsStatus: runStatus(periodStatus, cardTimes.buckets, audit.status),
    asOf: Math.max(asOf, audit.dataUpdatedAt),
    live: live ?? NO_LIVE_CARDS,
  };
}
