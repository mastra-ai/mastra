import type { Factory, SessionActivityResponse, WorkItemActivityResponse } from '@mastra/client-js';
import type { QueryKey, QueryStatus, UseQueryOptions } from '@tanstack/react-query';
import { skipToken, useQuery } from '@tanstack/react-query';

import { useFactory } from './context';
import { factoryKeys } from './keys';
import { useSessionActivityQuery } from './use-board-activity';
import { workItemActivityQueryOptions } from './use-work-items';
import type { WorkItemActivityDepth } from './use-work-items';

/** The most events the audit route returns in one page. */
const AUDIT_PAGE_SIZE = 200;
/** How many pages of run starts one read follows before it stops, keeping what it found. */
const MAX_RUN_START_PAGES = 20;
const DAY_MS = 24 * 60 * 60 * 1000;
const RUN_START_DAYS: Record<WorkItemActivityDepth, number> = { week: 7, month: 30 };

/** When runs started, newest first, and the instant after which the list is complete. */
export interface RunStarts {
  starts: readonly number[];
  /** `-Infinity` when every start of the period was read; otherwise the oldest start read. */
  completeAfter: number;
}

/** When the project's runs started over the last `depth`, read from its audit trail. */
export function runStartsQueryOptions(
  factory: Factory | undefined,
  depth: WorkItemActivityDepth,
): UseQueryOptions<RunStarts, Error, RunStarts, QueryKey> {
  return {
    queryKey: factoryKeys.audit(factory?.factoryProjectId, 'run-starts', depth),
    staleTime: 60_000,
    queryFn: factory
      ? async ({ signal }) => {
          const from = Date.now() - RUN_START_DAYS[depth] * DAY_MS;
          const starts: number[] = [];
          let before: string | undefined;
          for (let page = 1; ; page += 1) {
            const { events, nextCursor } = await factory.auditEvents(
              { actions: ['factory.run.started'], limit: AUDIT_PAGE_SIZE, before },
              { signal },
            );
            starts.push(...events.map(event => Date.parse(event.occurredAt)));
            const oldest = events.at(-1);
            if (!nextCursor || !oldest) return { starts, completeAfter: Number.NEGATIVE_INFINITY };
            const oldestAt = Date.parse(oldest.occurredAt);
            if (oldestAt < from || page === MAX_RUN_START_PAGES) return { starts, completeAfter: oldestAt };
            if (nextCursor === before) throw new Error('Audit pagination cursor did not advance');
            before = nextCursor;
          }
        }
      : skipToken,
  };
}

/** What a Factory's activity band shows, as its host read it. */
export interface FactoryActivityData {
  /** When cards came in and shipped: the depth asked for, or the other one while it loads. */
  cardTimes: WorkItemActivityResponse;
  runStarts: RunStarts;
  /** Whether the run starts were read, are loading, or couldn't be read. */
  runsStatus: QueryStatus;
  /** How many cards have a session running or waiting on a person; undefined when the host can't say. */
  live: SessionActivityResponse['cards'] | undefined;
  /** When the newest of these answers arrived. */
  updatedAt: number;
}

const NO_CARD_TIMES: WorkItemActivityResponse = { total: 0, createdAt: [], doneAt: [] };
const NO_RUN_STARTS: RunStarts = { starts: [], completeAfter: Number.NEGATIVE_INFINITY };

/**
 * The project's card times, run starts and live sessions over the last `depth`, for the activity band. A host
 * that answers 404 to any of them shows less: no cards hides the band, no session activity leaves `live` unset.
 */
export function useFactoryActivity(factoryProjectId: string, depth: WorkItemActivityDepth): FactoryActivityData {
  const factory = useFactory(factoryProjectId);
  const week = useQuery({ ...workItemActivityQueryOptions(factory, 'week'), enabled: depth === 'week' });
  const month = useQuery({ ...workItemActivityQueryOptions(factory, 'month'), enabled: depth === 'month' });
  // A depth just chosen has no answer yet: the other depth's stands in, so the band and its menu stay up.
  // The month's instants contain the week's, and the week's show the last seven days of a month still loading.
  const [asked, other] = depth === 'month' ? [month, week] : [week, month];
  const shown = asked.data ? asked : other;
  const runs = useQuery(runStartsQueryOptions(factory, depth));
  const live = useSessionActivityQuery(factoryProjectId).data?.cards;
  return {
    cardTimes: shown.data ?? NO_CARD_TIMES,
    runStarts: runs.data ?? NO_RUN_STARTS,
    runsStatus: runs.status,
    live,
    updatedAt: Math.max(shown.dataUpdatedAt, runs.dataUpdatedAt),
  };
}
