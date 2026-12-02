import { useDataset } from '@mastra/react/hooks/datasets';
import type { ReviewItem } from '@mastra/react/hooks/review';
import { getReviewTagVocabulary } from '../utils/review-tags';

/**
 * The tags to offer when tagging review items: those already on the items, plus the dataset's own once it has loaded.
 * Without a dataset, the items' tags only.
 */
export function useReviewTagVocabulary(datasetId: string | undefined, items: ReviewItem[]): string[] {
  const { data: dataset } = useDataset({ datasetId: datasetId ?? '', queryOptions: { enabled: Boolean(datasetId) } });
  return getReviewTagVocabulary(dataset?.tags ?? [], items);
}
