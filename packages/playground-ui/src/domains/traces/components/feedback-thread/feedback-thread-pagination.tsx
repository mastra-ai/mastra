import { Button } from '@/ds/components/Button';
import { IconChevronLeftMedium } from '@/ds/icons/central/IconChevronLeftMedium';
import { IconChevronRightMedium } from '@/ds/icons/central/IconChevronRightMedium';

export type FeedbackThreadPaginationProps = {
  /** The page shown, from 0. */
  page: number;
  /** Another page follows this one. */
  hasMore: boolean;
  onPageChange: (page: number) => void;
};

/** Previous and Next under the feedback, once there is more than one page. */
export function FeedbackThreadPagination({ page, hasMore, onPageChange }: FeedbackThreadPaginationProps) {
  if (!hasMore && page === 0) return null;
  return (
    <div className="flex items-center gap-2">
      <Button
        icon={<IconChevronLeftMedium />}
        size="sm"
        variant="ghost"
        disabled={page === 0}
        onClick={() => onPageChange(page - 1)}
      >
        Previous
      </Button>
      <Button
        icon={<IconChevronRightMedium />}
        size="sm"
        variant="ghost"
        disabled={!hasMore}
        onClick={() => onPageChange(page + 1)}
      >
        Next
      </Button>
    </div>
  );
}
