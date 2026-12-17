import type { KnowledgeItemLinksResponse, KnowledgeSequenceResponse, MastraClient } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { skipToken, useQueries, useQuery } from '@tanstack/react-query';
import { useMastraClient } from '../../mastra-client-context';

/** One read of a sequence page's items: filters, plus `cursor` for a later page. */
export type KnowledgeSequenceRequest = NonNullable<Parameters<ReturnType<MastraClient['getKnowledge']>['sequence']>[1]>;

/** Under `['knowledge', knowledgeKey]`, so invalidating an instance's queries refetches its sequences too. */
export const knowledgeSequenceQueryKey = (
  knowledgeKey: string | undefined,
  pageId: string,
  request: KnowledgeSequenceRequest,
) => ['knowledge', knowledgeKey, 'sequence', pageId, request] as const;

/**
 * A sequence page's items, one query per request in order: the first page, then each later page by cursor.
 * Only a request without a cursor refetches at `refetchInterval`; later pages are read once.
 */
export function useKnowledgeSequence({
  knowledgeKey,
  pageId,
  requests,
  refetchInterval = false,
}: {
  knowledgeKey: string | undefined;
  pageId: string;
  requests: KnowledgeSequenceRequest[];
  refetchInterval?: number | false;
}): UseQueryResult<KnowledgeSequenceResponse, Error>[] {
  const client = useMastraClient();
  return useQueries({
    queries: requests.map(request => ({
      queryKey: knowledgeSequenceQueryKey(knowledgeKey, pageId, request),
      queryFn: knowledgeKey ? () => client.getKnowledge(knowledgeKey).sequence(pageId, request) : skipToken,
      refetchInterval: request.cursor ? false : refetchInterval,
    })),
  });
}

/**
 * The first `limit` live items of each sequence page, one query per id in order, for short previews.
 * Read once and kept for 30 s; never polled.
 */
export function useKnowledgeSequencePreviews({
  knowledgeKey,
  pageIds,
  limit,
}: {
  knowledgeKey: string | undefined;
  pageIds: string[];
  limit: number;
}): UseQueryResult<KnowledgeSequenceResponse, Error>[] {
  const client = useMastraClient();
  return useQueries({
    queries: pageIds.map(pageId => {
      const request: KnowledgeSequenceRequest = { limit, includeDeleted: false };
      return {
        queryKey: knowledgeSequenceQueryKey(knowledgeKey, pageId, request),
        queryFn: knowledgeKey ? () => client.getKnowledge(knowledgeKey).sequence(pageId, request) : skipToken,
        staleTime: 30_000,
      };
    }),
  });
}

/**
 * The links of the given items on one timeline, in and out, from the item-links window. Reads nothing
 * until there are items to ask about.
 */
export function useKnowledgeItemLinks({
  knowledgeKey,
  pageId,
  itemIds,
  refetchInterval = false,
}: {
  knowledgeKey: string | undefined;
  pageId: string | undefined;
  itemIds: string[];
  refetchInterval?: number | false;
}): UseQueryResult<KnowledgeItemLinksResponse, Error> {
  const client = useMastraClient();
  return useQuery({
    queryKey: ['knowledge', knowledgeKey, 'item-links', pageId, itemIds] as const,
    queryFn:
      knowledgeKey && pageId && itemIds.length > 0
        ? () => client.getKnowledge(knowledgeKey).itemLinks(pageId, { itemIds })
        : skipToken,
    staleTime: 30_000,
    placeholderData: (previousData, previousQuery) =>
      itemIds.length > 0 && previousQuery?.queryKey[1] === knowledgeKey && previousQuery?.queryKey[3] === pageId
        ? previousData
        : undefined,
    refetchInterval,
  });
}
