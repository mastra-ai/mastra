import type { UpdateExperimentResultParams } from '@mastra/client-js';
import { useDatasetMutations } from '@mastra/react/hooks/datasets';
import type { ReviewItem } from '@mastra/react/hooks/review';

type ReviewItemChange = Pick<UpdateExperimentResultParams, 'status' | 'tags'>;

/**
 * Saves changes to review items. Each action resolves once every item is saved and rejects when one failed; the
 * saved ones stay saved. Items without an experiment or a dataset have no stored result to change and are skipped.
 */
export function useReviewItemActions() {
  const { updateExperimentResult } = useDatasetMutations();

  const save = (item: ReviewItem, change: ReviewItemChange) => {
    if (!item.experimentId || !item.datasetId) return Promise.resolve();
    return updateExperimentResult.mutateAsync({
      datasetId: item.datasetId,
      experimentId: item.experimentId,
      resultId: item.id,
      ...change,
    });
  };

  return {
    /** Marks the items as reviewed: they leave the queue for the completed list. */
    complete: (items: ReviewItem[]) => Promise.all(items.map(item => save(item, { status: 'complete' }))),
    /** Takes the items out of the queue without reviewing them. */
    removeFromQueue: (items: ReviewItem[]) => Promise.all(items.map(item => save(item, { status: null }))),
    /** Replaces the tags of each item. */
    retag: (changes: Array<{ item: ReviewItem; tags: string[] }>) =>
      Promise.all(changes.map(({ item, tags }) => save(item, { tags }))),
  };
}
