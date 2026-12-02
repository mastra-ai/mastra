import { ExperimentResultsList } from '@mastra/playground-ui/domains/experiments/components/experiment-results-list';
import type { FeaturedReviewItem } from '../hooks/use-featured-review-item';
import { useLoadPagesUntilShown } from '../hooks/use-load-pages-until-shown';
import { useShownReviewItems } from '../hooks/use-shown-review-items';
import type { ReviewListStatus, ReviewScope } from '../types';
import { ReviewList, ReviewListEmpty, ReviewListError, ReviewListSkeleton } from './review-list';
import type { ReviewListSelection } from './review-list';

export interface ReviewItemsListProps {
  scope: ReviewScope;
  status: ReviewListStatus;
  tag?: string;
  featured: FeaturedReviewItem;
  /** Lets the user pick rows for the bulk actions; the completed list takes none. */
  selection?: ReviewListSelection;
}

/** Loads the items of the picked status and shows a skeleton, the error, the empty state or the rows, paged on scroll. */
export function ReviewItemsList({ scope, status, tag, featured, selection }: ReviewItemsListProps) {
  const { query, items } = useShownReviewItems({ scope, status, tag });
  const isFeaturedUnloaded = featured.id !== undefined && !items.some(item => item.id === featured.id);
  useLoadPagesUntilShown(query, items.length === 0 || isFeaturedUnloaded);

  // Matches may sit on a later page: keep the skeleton while those load rather than flash the empty state.
  if (query.isLoading || (items.length === 0 && query.hasNextPage)) {
    return <ReviewListSkeleton selectable={selection !== undefined} />;
  }
  if (!query.data && query.error) return <ReviewListError error={query.error} />;
  if (items.length === 0) return <ReviewListEmpty status={status} />;

  return (
    <ReviewList items={items} featuredItemId={featured.id} onItemClick={featured.toggle} selection={selection}>
      {query.isFetchingNextPage && <ExperimentResultsList.LoadingMore />}
      {query.hasNextPage && !query.isFetchingNextPage && (
        <ExperimentResultsList.NextPage setEndOfListElement={query.setEndOfListElement} />
      )}
    </ReviewList>
  );
}
