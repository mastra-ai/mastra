import { Button } from '@/ds/components/Button';
import { CommentItemActions } from '@/ds/components/Comment';
import { DropdownMenu } from '@/ds/components/DropdownMenu';
import { IconClipboard2 } from '@/ds/icons/central/IconClipboard2';
import { IconDotGrid1x3Horizontal } from '@/ds/icons/central/IconDotGrid1x3Horizontal';
import { Icon } from '@/ds/icons/Icon';
import { TrashIcon } from '@/ds/icons/TrashIcon';

export type FeedbackItemActionsProps = {
  /** Offers "Mark reviewed" when given. */
  onMarkReviewed?: () => void;
  /** The row's review update is in flight, so "Mark reviewed" waits for it. */
  markReviewedDisabled: boolean;
  /** Offers "Delete feedback" when given. */
  onRequestDelete?: () => void;
};

/** A feedback row's actions menu. */
export function FeedbackItemActions({
  onMarkReviewed,
  markReviewedDisabled,
  onRequestDelete,
}: FeedbackItemActionsProps) {
  return (
    <CommentItemActions>
      <DropdownMenu>
        <DropdownMenu.Trigger
          render={
            <Button size="icon-sm" variant="ghost" aria-label="Feedback actions">
              <IconDotGrid1x3Horizontal />
            </Button>
          }
        />
        <DropdownMenu.Content align="end">
          {onMarkReviewed && (
            <DropdownMenu.Item disabled={markReviewedDisabled} onSelect={onMarkReviewed}>
              <Icon size="xs">
                <IconClipboard2 />
              </Icon>
              Mark reviewed
            </DropdownMenu.Item>
          )}
          {onRequestDelete && (
            <DropdownMenu.Item onSelect={onRequestDelete}>
              <Icon size="xs">
                <TrashIcon />
              </Icon>
              Delete feedback
            </DropdownMenu.Item>
          )}
        </DropdownMenu.Content>
      </DropdownMenu>
    </CommentItemActions>
  );
}
