import { Button } from '@mastra/playground-ui/components/Button';
import { DropdownMenu } from '@mastra/playground-ui/components/DropdownMenu';
import { usePendingAction } from '@mastra/playground-ui/hooks/use-pending-action';
import { IconDotGrid1x3Horizontal } from '@mastra/playground-ui/icons/central/IconDotGrid1x3Horizontal';
import { IconSparklesTwo } from '@mastra/playground-ui/icons/central/IconSparklesTwo';
import { Icon } from '@mastra/playground-ui/icons/Icon';
import { TrashIcon } from '@mastra/playground-ui/icons/TrashIcon';
import type { ReviewItem } from '@mastra/react/hooks/review';
import { useState } from 'react';
import { useReviewItemActions } from '../hooks/use-review-item-actions';
import { useTagProposals } from '../hooks/use-tag-proposals';
import { failureToast } from '../utils/failure-toast';
import { ReviewAnalyzeDialog } from './review-analyze-dialog';
import { ReviewProposalsDialog } from './review-proposals-dialog';

export interface ReviewMoreActionsProps {
  /** Every queued item, so accepted proposals land on the item's current tags. */
  items: ReviewItem[];
  selectedItems: ReviewItem[];
  tagVocabulary: string[];
  /** Called with the items once they have left the queue. */
  onLeaveQueue: (itemIds: string[]) => void;
}

/**
 * The menu of rarer actions on the selected items: have a model propose tags (then review its proposals), or take
 * the items out of the queue. The menu button spins while either runs.
 */
export function ReviewMoreActions({ items, selectedItems, tagVocabulary, onLeaveQueue }: ReviewMoreActionsProps) {
  const { removeFromQueue, retag } = useReviewItemActions();
  const tagProposals = useTagProposals();
  const [isAnalyzeOpen, setAnalyzeOpen] = useState(false);
  const analysis = usePendingAction(tagProposals.propose, { onError: failureToast('Analysis failed') });
  const removal = usePendingAction(
    async () => {
      await removeFromQueue(selectedItems);
      onLeaveQueue(selectedItems.map(item => item.id));
    },
    { onError: failureToast('Failed to remove the items from the queue') },
  );

  return (
    <>
      <DropdownMenu>
        <DropdownMenu.Trigger asChild>
          <Button size="icon-md" aria-label="More actions" loading={analysis.isRunning || removal.isRunning}>
            <IconDotGrid1x3Horizontal />
          </Button>
        </DropdownMenu.Trigger>
        <DropdownMenu.Content align="end">
          <DropdownMenu.Item onSelect={() => setAnalyzeOpen(true)}>
            <Icon size="xs">
              <IconSparklesTwo />
            </Icon>
            Analyze
          </DropdownMenu.Item>
          <DropdownMenu.Separator />
          <DropdownMenu.Item onSelect={() => void removal.run()}>
            <Icon size="xs">
              <TrashIcon />
            </Icon>
            Remove from queue
          </DropdownMenu.Item>
        </DropdownMenu.Content>
      </DropdownMenu>

      <ReviewAnalyzeDialog
        open={isAnalyzeOpen}
        onOpenChange={setAnalyzeOpen}
        itemCount={selectedItems.length}
        onAnalyze={request => {
          setAnalyzeOpen(false);
          void analysis.run(selectedItems, tagVocabulary, request);
        }}
      />
      <ReviewProposalsDialog
        open={tagProposals.isReviewing}
        onOpenChange={tagProposals.setReviewing}
        proposals={tagProposals.proposals}
        items={items}
        onAccept={retag}
      />
    </>
  );
}
