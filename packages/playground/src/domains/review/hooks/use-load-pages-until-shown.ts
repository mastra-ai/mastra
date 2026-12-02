import type { ReviewItem } from '@mastra/react/hooks/review';
import type { UseInfiniteQueryResult } from '@tanstack/react-query';
import { useEffect } from 'react';

type PagedReviewItems = Pick<UseInfiniteQueryResult<ReviewItem[]>, 'hasNextPage' | 'isFetching' | 'fetchNextPage'>;

/**
 * Tag filters and deep links only see the pages loaded so far: while `needsMore`, load the next page. It waits for
 * a refetch to settle first, as `fetchNextPage` would cancel the refresh that follows a status change.
 */
export function useLoadPagesUntilShown(
  { hasNextPage, isFetching, fetchNextPage }: PagedReviewItems,
  needsMore: boolean,
) {
  useEffect(() => {
    if (needsMore && hasNextPage && !isFetching) void fetchNextPage({ cancelRefetch: false });
  }, [needsMore, hasNextPage, isFetching, fetchNextPage]);
}
