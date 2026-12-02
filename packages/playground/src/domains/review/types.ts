import type { InfiniteReviewItemsOptions } from '@mastra/react/hooks/review';

/** `review`: items awaiting review. `completed`: items marked as reviewed, kept for auditing. */
export type ReviewListStatus = 'review' | 'completed';

/**
 * Which experiments' results the queue lists: one experiment, the runs of one target, or the whole project.
 * `experiments` replaces the target-based discovery with the host's own list, even an empty one.
 */
export type ReviewScope = Pick<InfiniteReviewItemsOptions, 'experimentId' | 'targetType' | 'targetId' | 'experiments'>;

export interface ReviewTagOption {
  value: string;
  label: string;
}

/** The status and tag filters of the queue, for a host that draws them itself. */
export interface ReviewListFilters {
  status: ReviewListStatus;
  onStatusChange: (status: ReviewListStatus) => void;
  /** `undefined` → every tag. */
  tag?: string;
  onTagChange: (tag: string | undefined) => void;
  /** Tags present on the review items (most used first), plus `UNTAGGED_TAG` when some items have none. */
  tagOptions: ReviewTagOption[];
}
