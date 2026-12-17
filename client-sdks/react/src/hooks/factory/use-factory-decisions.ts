import type {
  Factory,
  FactoryDecisionAction,
  FactoryDecisionPage,
  FactoryDecisionStatus,
  FactoryDecisionSummary,
  RunQueueResponse,
} from '@mastra/client-js';
import type {
  InfiniteData,
  UseInfiniteQueryOptions,
  UseInfiniteQueryResult,
  UseQueryOptions,
} from '@tanstack/react-query';
import {
  infiniteQueryOptions,
  queryOptions,
  skipToken,
  useInfiniteQuery,
  useMutation,
  useQuery,
  useQueryClient,
} from '@tanstack/react-query';
import { useMemo } from 'react';
import { useFactory } from './context';
import { factoryKeys } from './keys';

export function factoryDecisionStatusQueryOptions(
  factory: Factory | undefined,
  statuses: FactoryDecisionStatus[],
): UseQueryOptions<FactoryDecisionPage, Error, FactoryDecisionPage, ReturnType<typeof factoryKeys.decisions>> {
  return queryOptions({
    queryKey: factoryKeys.decisions(factory?.factoryProjectId, statuses.join(',')),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.decisions({ statuses, limit: 50 }) : skipToken,
    staleTime: 1_000,
  });
}

export function useFactoryDecisionStatus(factoryProjectId: string | undefined, statuses: FactoryDecisionStatus[]) {
  return useQuery(factoryDecisionStatusQueryOptions(useFactory(factoryProjectId), statuses));
}

/** Automated runs waiting for a run slot; the feed refreshes it with the board's decisions. */
export function runQueueQueryOptions(
  factory: Factory | undefined,
): UseQueryOptions<RunQueueResponse, Error, RunQueueResponse, ReturnType<typeof factoryKeys.runQueue>> {
  return queryOptions({
    queryKey: factoryKeys.runQueue(factory?.factoryProjectId),
    // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
    queryFn: factory ? () => factory.runQueue() : skipToken,
    staleTime: 1_000,
  });
}

export function useRunQueue(factoryProjectId: string | undefined) {
  return useQuery(runQueueQueryOptions(useFactory(factoryProjectId)));
}

/** Release, turn down, or requeue one queued effect. */
export function useFactoryDecisionAction(factoryProjectId: string | undefined, action: FactoryDecisionAction) {
  const factory = useFactory(factoryProjectId);
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (decisionId: string) => {
      if (!factory) throw new Error('Factory project is required');
      return factory.actOnDecision(decisionId, action);
    },
    onSuccess: async () => {
      void queryClient.invalidateQueries({ queryKey: factoryKeys.sessionRowsRoot(factoryProjectId) });
      await queryClient.invalidateQueries({ queryKey: factoryKeys.decisionsRoot(factoryProjectId) });
    },
  });
}

/** A page of decision history starts before this cursor; the first page has none. */
type DecisionCursor = string | undefined;
const FIRST_DECISION_PAGE: DecisionCursor = undefined;

export function factoryDecisionHistoryQueryOptions(
  factory: Factory | undefined,
  statusKey: string,
  statuses: FactoryDecisionStatus[] | undefined,
): UseInfiniteQueryOptions<
  FactoryDecisionPage,
  Error,
  InfiniteData<FactoryDecisionPage, DecisionCursor>,
  ReturnType<typeof factoryKeys.decisions>,
  DecisionCursor
> {
  return infiniteQueryOptions({
    // The key names the filter the pages were read under, so two filters never share pages.
    queryKey: factoryKeys.decisions(factory?.factoryProjectId, `${statusKey}:${statuses?.join(',') ?? 'all'}`),
    queryFn: factory
      ? // No abort signal: route loaders send this read, and it must not stop when a loading state unmounts.
        ({ pageParam }: { pageParam: DecisionCursor }) => factory.decisions({ statuses, before: pageParam, limit: 25 })
      : skipToken,
    initialPageParam: FIRST_DECISION_PAGE,
    getNextPageParam: (lastPage: FactoryDecisionPage) => lastPage.nextCursor,
    staleTime: 2_000,
  });
}

export function useFactoryDecisionHistory(
  factoryProjectId: string | undefined,
  statusKey: string,
  statuses: FactoryDecisionStatus[] | undefined,
): UseInfiniteQueryResult<InfiniteData<FactoryDecisionPage, DecisionCursor>> {
  return useInfiniteQuery(factoryDecisionHistoryQueryOptions(useFactory(factoryProjectId), statusKey, statuses));
}

/** The decisions a board shows on its cards: proposed, in flight, or failed. */
const BOARD_DECISION_STATUSES: FactoryDecisionStatus[] = ['pending', 'proposed', 'leased', 'retry', 'failed'];

/** The read behind the board's decisions, also used to load them ahead of a page. */
export function boardDecisionsQueryOptions(factory: Factory | undefined) {
  return factoryDecisionStatusQueryOptions(factory, BOARD_DECISION_STATUSES);
}

/** What a board knows of each card's decisions: the run proposed on it, and the effect in flight or failed behind it. */
export interface ItemDecisions {
  proposalByItem: ReadonlyMap<string, FactoryDecisionSummary>;
  effectByItem: ReadonlyMap<string, FactoryDecisionSummary>;
}

const NO_ITEM_DECISIONS: ItemDecisions = { proposalByItem: new Map(), effectByItem: new Map() };

/** Per card: the run proposed on it, and the effect already in flight or failed behind it. */
export function itemDecisions(page: FactoryDecisionPage | undefined): ItemDecisions {
  if (!page) return NO_ITEM_DECISIONS;
  const proposalByItem = new Map<string, FactoryDecisionSummary>();
  const effectByItem = new Map<string, FactoryDecisionSummary>();
  for (const decision of page.decisions) {
    if (!decision.workItemId) continue;
    const bucket = decision.status === 'proposed' ? proposalByItem : effectByItem;
    if (!bucket.has(decision.workItemId)) bucket.set(decision.workItemId, decision);
  }
  return { proposalByItem, effectByItem };
}

/** The board's decisions, read once for every card on it. */
export function useBoardDecisionsQuery(factoryProjectId: string | undefined) {
  return useQuery(boardDecisionsQueryOptions(useFactory(factoryProjectId)));
}

/** Per card: the run proposed on it, and the effect already in flight or failed behind it. */
export function useItemDecisions(factoryProjectId: string | undefined) {
  const status = useBoardDecisionsQuery(factoryProjectId);
  const byItem = useMemo(() => itemDecisions(status.data), [status.data]);
  // Refused or never answered, the decisions say nothing of what is queued on a card now.
  return { ...byItem, isPending: status.isPending, isCurrent: status.isSuccess };
}

/** The board's decisions with the actions a person takes on them. */
export function useBoardDecisions(factoryProjectId: string) {
  const { proposalByItem, effectByItem, isCurrent } = useItemDecisions(factoryProjectId);
  const approve = useFactoryDecisionAction(factoryProjectId, 'approve');
  const dismiss = useFactoryDecisionAction(factoryProjectId, 'dismiss');
  const retry = useFactoryDecisionAction(factoryProjectId, 'retry');

  return {
    proposalByItem,
    effectByItem,
    isCurrent,
    approvingId: approve.isPending ? approve.variables : undefined,
    approve: (decisionId: string) => approve.mutate(decisionId),
    dismiss: (decisionId: string) => dismiss.mutate(decisionId),
    retryingId: retry.isPending ? retry.variables : undefined,
    retry: (decisionId: string) => retry.mutate(decisionId),
    error: [approve, dismiss, retry].find(mutation => mutation.isError)?.error,
  };
}
