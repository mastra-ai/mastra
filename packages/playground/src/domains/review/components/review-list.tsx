import { EmptyState } from '@mastra/playground-ui/components/EmptyState';
import { ExperimentResultsList } from '@mastra/playground-ui/domains/experiments/components/experiment-results-list';
import type { ReviewItem } from '@mastra/react/hooks/review';
import type { ReactNode } from 'react';
import type { ReviewListStatus } from '../types';

const REVIEW_LIST_COLUMNS = [
  { name: 'itemId', label: 'Item ID', size: 'auto' },
  { name: 'input', label: 'Input', size: '20rem' },
  { name: 'tags', label: 'Tags', size: 'auto' },
  { name: 'scores', label: 'Scores', size: '6rem' },
];

export interface ReviewListSelection {
  selectedIds: Set<string>;
  toggleSelect: (itemId: string) => void;
  toggleSelectAll: () => void;
}

export interface ReviewListProps {
  items: ReviewItem[];
  featuredItemId?: string;
  onItemClick: (itemId: string) => void;
  /** Gives each row a checkbox and the header a select-all one. */
  selection?: ReviewListSelection;
  /** Under the rows: `ExperimentResultsList.NextPage` while there is another page, `.LoadingMore` while it loads. */
  children?: ReactNode;
}

/** The review items the host loaded, as rows of the experiment results list. */
export function ReviewList({ items, featuredItemId, onItemClick, selection, children }: ReviewListProps) {
  return (
    <ExperimentResultsList
      results={items}
      featuredResultId={featuredItemId ?? null}
      onResultClick={onItemClick}
      columns={REVIEW_LIST_COLUMNS}
      selectedIds={selection?.selectedIds}
      onToggleSelect={selection?.toggleSelect}
      onToggleSelectAll={selection?.toggleSelectAll}
    >
      {children}
    </ExperimentResultsList>
  );
}

export interface ReviewListSkeletonProps {
  /** Whether the rows will get a checkbox. */
  selectable: boolean;
}

/** The list's place while its first page loads: the same columns, skeleton rows. */
export function ReviewListSkeleton({ selectable }: ReviewListSkeletonProps) {
  return (
    <ExperimentResultsList.Skeleton
      columnSizes={REVIEW_LIST_COLUMNS.map(column => column.size)}
      selectable={selectable}
      label="Loading review items"
    />
  );
}

export interface ReviewListErrorProps {
  error: Error;
}

/** The list's place when its items failed to load. */
export function ReviewListError({ error }: ReviewListErrorProps) {
  return (
    <EmptyState tone="error" variant="fill" titleSlot="Failed to load review items" descriptionSlot={error.message} />
  );
}

export interface ReviewListEmptyProps {
  status: ReviewListStatus;
}

/** The list's place when nothing has the picked status. */
export function ReviewListEmpty({ status }: ReviewListEmptyProps) {
  if (status === 'completed') {
    return (
      <EmptyState
        variant="fill"
        titleSlot="No completed reviews yet"
        descriptionSlot="Items marked as complete will appear here for auditing."
      />
    );
  }
  return (
    <EmptyState
      variant="fill"
      titleSlot="No items to review"
      descriptionSlot="When experiment results are flagged for review, they will appear here."
    />
  );
}
