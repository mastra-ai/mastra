import { Button } from '@mastra/playground-ui/components/Button';
import { usePendingAction } from '@mastra/playground-ui/hooks/use-pending-action';
import { IconCircleCheck } from '@mastra/playground-ui/icons/central/IconCircleCheck';
import type { ReviewItem } from '@mastra/react/hooks/review';
import { useReviewItemActions } from '../hooks/use-review-item-actions';
import { useReviewTagVocabulary } from '../hooks/use-review-tag-vocabulary';
import { failureToast } from '../utils/failure-toast';
import { ReviewMoreActions } from './review-more-actions';
import { BulkTagPicker } from '@/domains/shared/components/bulk-tag-picker';

export interface ReviewBulkActionsProps {
  /** When set, the dataset's tags join the ones offered by the tag picker. */
  datasetId?: string;
  /** Every queued item: their tags are offered by the tag picker. */
  items: ReviewItem[];
  selectedItems: ReviewItem[];
  /** Called with the items once they have left the queue (reviewed or removed). */
  onLeaveQueue: (itemIds: string[]) => void;
}

/** Tags, marks as reviewed, or (through the menu) analyzes or removes the selected items. */
export function ReviewBulkActions({ datasetId, items, selectedItems, onLeaveQueue }: ReviewBulkActionsProps) {
  const tagVocabulary = useReviewTagVocabulary(datasetId, items);
  const { complete, retag } = useReviewItemActions();
  const tagging = usePendingAction(retag, { onError: failureToast('Failed to tag the items') });
  const completion = usePendingAction(
    async () => {
      await complete(selectedItems);
      onLeaveQueue(selectedItems.map(item => item.id));
    },
    { onError: failureToast('Failed to mark the items as reviewed') },
  );

  const addTag = (tag: string) =>
    void tagging.run(
      selectedItems.filter(item => !item.tags.includes(tag)).map(item => ({ item, tags: [...item.tags, tag] })),
    );
  const removeTag = (tag: string) =>
    void tagging.run(
      selectedItems
        .filter(item => item.tags.includes(tag))
        .map(item => ({ item, tags: item.tags.filter(itemTag => itemTag !== tag) })),
    );

  return (
    <>
      <BulkTagPicker
        size="md"
        selectedCount={selectedItems.length}
        vocabulary={tagVocabulary}
        onApplyTag={addTag}
        onRemoveTag={removeTag}
        onNewTag={addTag}
      />
      <Button
        variant="primary"
        onClick={() => void completion.run()}
        loading={completion.isRunning}
        icon={<IconCircleCheck />}
      >
        Mark as reviewed
      </Button>
      <ReviewMoreActions
        items={items}
        selectedItems={selectedItems}
        tagVocabulary={tagVocabulary}
        onLeaveQueue={onLeaveQueue}
      />
    </>
  );
}
