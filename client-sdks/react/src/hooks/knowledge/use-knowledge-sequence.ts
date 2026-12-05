import type { KnowledgeSequenceResponse, MastraClient } from '@mastra/client-js';
import type { UseQueryResult } from '@tanstack/react-query';
import { skipToken, useQueries } from '@tanstack/react-query';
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
