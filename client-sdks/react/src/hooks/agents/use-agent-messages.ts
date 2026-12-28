import type { MastraClient } from '@mastra/client-js';
import type { MastraDBMessage } from '@mastra/core/agent/message-list';
import { hashKey, skipToken, useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import type { InfiniteData, QueryKey } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useMastraClient } from '../../mastra-client-context';
import type { MastraInfiniteQueryOptions } from '../shared/query-options';

type AgentMessagesPage = Awaited<ReturnType<MastraClient['listThreadMessages']>>;

type AgentMessagesPages = InfiniteData<AgentMessagesPage, string>;

type AgentMessagesData = AgentMessagesPages & { messages: MastraDBMessage[] };

interface AgentThread {
  threadId?: string;
  agentId: string;
  requestContext?: Record<string, any>;
}

export interface UseAgentMessagesProps<TData = AgentMessagesData> {
  threadId?: string;
  agentId: string;
  memory: boolean;
  requestContext?: Record<string, any>;
  queryOptions?: MastraInfiniteQueryOptions<AgentMessagesPage, TData, QueryKey, string>;
}

const agentMessagesQueryKey = ({ threadId, agentId, requestContext }: AgentThread) =>
  ['memory', 'messages', threadId, agentId, requestContext] as const;

/** Under the history's own key, so what removes a thread's history removes this too. */
const keptPageQueryKey = (historyKey: QueryKey) => [...historyKey, 'kept'] as const;

const KEPT_FOR_MS = 5 * 60 * 1000;

const PER_PAGE = 40;

const NEWEST_PAGE = '';

const createdAtMs = (message: MastraDBMessage) => new Date(message.createdAt).getTime();

const byCreatedAt = (a: MastraDBMessage, b: MastraDBMessage) => createdAtMs(a) - createdAtMs(b);

const listMessagesPage = (
  client: MastraClient,
  { threadId, agentId, requestContext }: AgentThread & { threadId: string },
  olderThan: string,
) =>
  client.listThreadMessages(threadId, {
    agentId,
    requestContext,
    includeSystemReminders: true,
    perPage: PER_PAGE,
    orderBy: { field: 'createdAt', direction: 'DESC' },
    // Inclusive bound: messages sharing the oldest createdAt of the previous page
    // may have been cut off by perPage, so re-ask for them and dedupe by id below.
    filter: olderThan ? { dateRange: { end: new Date(olderThan) } } : undefined,
  });

export const useAgentMessages = <TData = AgentMessagesData>({
  threadId,
  agentId,
  memory,
  requestContext,
  queryOptions,
}: UseAgentMessagesProps<TData>) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const queryKey = agentMessagesQueryKey({ threadId, agentId, requestContext });

  return useInfiniteQuery({
    queryKey,
    placeholderData: (): AgentMessagesPages | undefined => {
      // The server has refused the thread since, so what was kept of it is not shown while it is asked again.
      if (queryClient.getQueryState(queryKey)?.errorUpdateCount) return undefined;
      const page = queryClient.getQueryData<AgentMessagesPage>(keptPageQueryKey(queryKey));
      return page?.messages.length ? { pages: [page], pageParams: [NEWEST_PAGE] } : undefined;
    },
    initialPageParam: NEWEST_PAGE,
    queryFn:
      memory && threadId
        ? ({ pageParam: olderThan }) => listMessagesPage(client, { threadId, agentId, requestContext }, olderThan)
        : skipToken,
    getNextPageParam: (lastPage, _allPages, lastPageParam) => {
      if (!lastPage.hasMore || lastPage.messages.length === 0) return undefined;
      const next = new Date(Math.min(...lastPage.messages.map(createdAtMs))).toISOString();
      // A full page of same-timestamp messages would re-request itself forever.
      return next === lastPageParam ? undefined : next;
    },
    select: (data): TData => {
      const seen = new Set<string>();
      const messages = data.pages
        .flatMap(page => page.messages)
        .filter(message => {
          if (seen.has(message.id)) return false;
          seen.add(message.id);
          return true;
        })
        .sort(byCreatedAt);
      return { ...data, messages } as AgentMessagesData as TData;
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    ...queryOptions,
  });
};

export interface UseKeepAgentMessagesProps extends AgentThread {
  /** Whether a run is going in the thread, or waits for an answer. */
  isRunning: boolean;
}

/**
 * Keeps the newest page of a thread's history for five minutes after the thread closes. `useAgentMessages` then opens
 * on it, as placeholder data (`isPlaceholderData`), while it asks the server again. Give both the same `threadId`,
 * `agentId` and `requestContext`. A thread closed during a run is not kept: it goes on without the reader.
 */
export const useKeepAgentMessages = ({ threadId, agentId, requestContext, isRunning }: UseKeepAgentMessagesProps) => {
  const client = useMastraClient();
  const queryClient = useQueryClient();
  const queryHash = hashKey(agentMessagesQueryKey({ threadId, agentId, requestContext }));
  const run = useRef<'going' | 'over'>(undefined);

  useEffect(() => {
    if (isRunning) run.current = 'going';
    else if (run.current) run.current = 'over';
  }, [isRunning]);

  useEffect(
    () => () => {
      const lastRun = run.current;
      run.current = undefined;
      const history = queryClient.getQueryCache().get<AgentMessagesPages>(queryHash);
      // Gone when the cache was cleared on sign-out; pending when the reader left before it loaded.
      if (!history || history.state.status === 'pending') return;
      const queryKey = keptPageQueryKey(history.queryKey);
      queryClient.removeQueries({ queryKey, exact: true });
      const page = history.state.data?.pages[0];
      // Invalidated when the thread was deleted, or refused by the server since it loaded.
      if (!threadId || !page || history.state.isInvalidated || lastRun === 'going') return;
      void queryClient.prefetchQuery({
        queryKey,
        // The history on screen was loaded before the run, so it lacks what the run wrote.
        queryFn: () =>
          lastRun === 'over' ? listMessagesPage(client, { threadId, agentId, requestContext }, NEWEST_PAGE) : page,
        gcTime: KEPT_FOR_MS,
      });
    },
    // The hash stands for the thread: a request context is often a new object with the same content.
    [queryHash, queryClient, client],
  );
};
