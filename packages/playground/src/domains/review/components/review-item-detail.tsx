import { useLinkComponent } from '@mastra/playground-ui/lib/framework';
import { useScoresByExperimentId } from '@mastra/react/hooks/datasets';
import type { ReviewItem } from '@mastra/react/hooks/review';
import type { FeaturedReviewItem } from '../hooks/use-featured-review-item';
import { useReviewItemActions } from '../hooks/use-review-item-actions';
import { useShownReviewItems } from '../hooks/use-shown-review-items';
import type { ReviewListStatus, ReviewScope } from '../types';
import { failureToast } from '../utils/failure-toast';
import { StudioExperimentResultDetail } from '@/domains/experiments/components/studio-experiment-result-detail';

interface ListedItem {
  item?: ReviewItem;
  previous?: ReviewItem;
  next?: ReviewItem;
}

/** The listed item with this id, and the rows around it. */
function findListedItem(items: ReviewItem[], itemId: string | undefined): ListedItem {
  const index = items.findIndex(item => item.id === itemId);
  if (index === -1) return {};
  return { item: items[index], previous: items[index - 1], next: items[index + 1] };
}

const reportCompleteFailure = failureToast('Failed to mark the item as reviewed');

export interface ReviewItemDetailProps {
  /** Shows the Feedback tabs on the result and trace drawers. */
  withFeedback: boolean;
  scope: ReviewScope;
  status: ReviewListStatus;
  tag?: string;
  featured: FeaturedReviewItem;
}

/**
 * The drawer of the open item, stepping through the listed rows. It stays mounted and closes by losing its item,
 * so it animates out. Items still in the queue can be marked as reviewed from it.
 */
export function ReviewItemDetail({ withFeedback, scope, status, tag, featured }: ReviewItemDetailProps) {
  const { paths } = useLinkComponent();
  const { items } = useShownReviewItems({ scope, status, tag });
  const { complete } = useReviewItemActions();
  const { item, previous, next } = findListedItem(items, featured.id);
  const { data: scoresByItemId } = useScoresByExperimentId({
    experimentId: item?.experimentId ?? '',
    queryOptions: { enabled: Boolean(item?.experimentId) },
  });

  const markReviewed = async (reviewed: ReviewItem) => {
    featured.close();
    await complete([reviewed]).catch(reportCompleteFailure);
  };

  return (
    <StudioExperimentResultDetail
      withFeedback={withFeedback}
      result={item}
      title={`Review item ${item?.id ?? ''}`}
      scores={item ? scoresByItemId?.[item.itemId] : undefined}
      experimentLink={item?.experimentId ? paths.experimentItemLink(item.experimentId, item.itemId) : undefined}
      onComplete={status === 'review' && item ? () => markReviewed(item) : undefined}
      onPrevious={previous && (() => featured.open(previous.id))}
      onNext={next && (() => featured.open(next.id))}
      onClose={featured.close}
    />
  );
}
