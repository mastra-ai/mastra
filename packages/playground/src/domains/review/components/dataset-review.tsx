import { Button } from '@mastra/playground-ui/components/Button';
import { useResultsSelection } from '@mastra/playground-ui/domains/experiments';
import { IconGauge } from '@mastra/playground-ui/icons/central/IconGauge';
import { useInfiniteReviewItems } from '@mastra/react/hooks/review';
import type { ReactNode } from 'react';
import { useState } from 'react';
import { useFeaturedReviewItem } from '../hooks/use-featured-review-item';
import type { ReviewListFilters, ReviewListStatus, ReviewScope } from '../types';
import { filterReviewItemsByTag, getReviewTagOptions } from '../utils/review-tags';
import { ReviewBulkActions } from './review-bulk-actions';
import { ReviewFilterSelects } from './review-filter-selects';
import { ReviewItemDetail } from './review-item-detail';
import { ReviewItemsList } from './review-items-list';
import { ReviewListSkeleton } from './review-list';
import { ReviewQueueLayout } from './review-queue-layout';

const WHOLE_PROJECT: ReviewScope = {};

export interface DatasetReviewProps {
  /** Shows the Feedback tabs on the result and trace drawers. */
  withFeedback: boolean;
  /** Which experiments' results the queue lists; the whole project when absent. */
  scope?: ReviewScope;
  /** When set, the dataset's tags join the tags offered when tagging items. */
  datasetId?: string;
  /** Opens this item once it is listed. A new value opens that item instead; `undefined` closes it. */
  featuredItemId?: string;
  breadcrumbs?: ReactNode;
  /** Draws the status and tag filters in place of the built-in selects (e.g. inside a shared filter bar). */
  renderFilters?: (filters: ReviewListFilters) => ReactNode;
  /** At the end of the toolbar, before the actions on the selected items. */
  toolbarEnd?: ReactNode;
  /** Shows a "Create scorer" action fed with the input and output of the listed queue items. */
  onCreateScorer?: (items: Array<{ input: unknown; output: unknown }>) => void;
}

/**
 * The review queue: items awaiting review (or, by status, those already reviewed), filtered by tag, selectable for
 * bulk actions, each opening in a drawer. It owns the filters, the selection and the open item; every part loads the
 * data it shows.
 */
export function DatasetReview({
  withFeedback,
  scope = WHOLE_PROJECT,
  datasetId,
  featuredItemId,
  breadcrumbs,
  renderFilters,
  toolbarEnd,
  onCreateScorer,
}: DatasetReviewProps) {
  const [status, setStatus] = useState<ReviewListStatus>('review');
  const [tag, setTag] = useState<string>();
  const featured = useFeaturedReviewItem(featuredItemId);
  const { data: queuedItems = [] } = useInfiniteReviewItems(scope);
  const listedQueue = filterReviewItemsByTag(queuedItems, tag);
  const selection = useResultsSelection(listedQueue);
  const isQueue = status === 'review';

  const filters: ReviewListFilters = {
    status,
    onStatusChange: next => {
      setStatus(next);
      featured.close();
    },
    tag,
    onTagChange: setTag,
    tagOptions: getReviewTagOptions(queuedItems),
  };
  const resetFilters = () => {
    setStatus('review');
    setTag(undefined);
    featured.close();
  };
  const leaveQueue = (itemIds: string[]) => {
    selection.clearSelection();
    if (featured.id !== undefined && itemIds.includes(featured.id)) featured.close();
  };

  const createScorer = isQueue && listedQueue.length > 0 ? onCreateScorer : undefined;
  const selectedItems = isQueue ? selection.selectedResults : [];
  const hasActions = Boolean(toolbarEnd) || createScorer !== undefined || selectedItems.length > 0;

  return (
    <ReviewQueueLayout
      breadcrumbs={breadcrumbs}
      filters={
        renderFilters ? renderFilters(filters) : <ReviewFilterSelects filters={filters} onReset={resetFilters} />
      }
      actions={
        hasActions && (
          <>
            {toolbarEnd}
            {createScorer && (
              <Button
                icon={<IconGauge />}
                size="md"
                onClick={() => createScorer(listedQueue.map(({ input, output }) => ({ input, output })))}
              >
                Create scorer
              </Button>
            )}
            {selectedItems.length > 0 && (
              <ReviewBulkActions
                datasetId={datasetId}
                items={queuedItems}
                selectedItems={selectedItems}
                onLeaveQueue={leaveQueue}
              />
            )}
          </>
        )
      }
      list={
        <ReviewItemsList
          scope={scope}
          status={status}
          tag={tag}
          featured={featured}
          selection={isQueue ? selection : undefined}
        />
      }
      detail={
        <ReviewItemDetail withFeedback={withFeedback} scope={scope} status={status} tag={tag} featured={featured} />
      }
    />
  );
}

export interface DatasetReviewSkeletonProps {
  breadcrumbs?: ReactNode;
}

/** The review queue's place while its host loads what it needs to render it (e.g. the experiments it lists). */
export function DatasetReviewSkeleton({ breadcrumbs }: DatasetReviewSkeletonProps) {
  return <ReviewQueueLayout breadcrumbs={breadcrumbs} list={<ReviewListSkeleton selectable />} />;
}
