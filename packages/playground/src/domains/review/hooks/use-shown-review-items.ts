import { useInfiniteCompletedItems, useInfiniteReviewItems } from '@mastra/react/hooks/review';
import type { ReviewListStatus, ReviewScope } from '../types';
import { filterReviewItemsByTag } from '../utils/review-tags';

export interface UseShownReviewItemsArgs {
  scope: ReviewScope;
  status: ReviewListStatus;
  tag?: string;
}

/**
 * The items listed for `status`, narrowed to `tag`, with the query that pages them in. Both queues load, so the
 * status filter switches between them without a wait; every caller shares the same cached queries.
 */
export function useShownReviewItems({ scope, status, tag }: UseShownReviewItemsArgs) {
  const review = useInfiniteReviewItems(scope);
  const completed = useInfiniteCompletedItems(scope);
  const query = status === 'completed' ? completed : review;

  return { query, items: filterReviewItemsByTag(query.data ?? [], tag) };
}
