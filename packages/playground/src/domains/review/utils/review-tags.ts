import type { ReviewItem } from '@mastra/react/hooks/review';
import type { ReviewTagOption } from '../types';

/** Tag filter value matching the items without any tag. */
export const UNTAGGED_TAG = '__untagged__';

type Tagged = Pick<ReviewItem, 'tags'>;

/** The items carrying `tag`, the untagged ones for `UNTAGGED_TAG`, or every item when no tag is picked. */
export function filterReviewItemsByTag<T extends Tagged>(items: T[], tag: string | undefined): T[] {
  if (!tag) return items;
  if (tag === UNTAGGED_TAG) return items.filter(item => item.tags.length === 0);
  return items.filter(item => item.tags.includes(tag));
}

/** The tags found on the items, most used first, led by `Untagged` when some items carry none. */
export function getReviewTagOptions(items: Tagged[]): ReviewTagOption[] {
  const counts = new Map<string, number>();
  for (const item of items) {
    for (const tag of item.tags) counts.set(tag, (counts.get(tag) ?? 0) + 1);
  }
  const byUse = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([tag]) => ({ value: tag, label: tag }));
  const hasUntagged = items.some(item => item.tags.length === 0);
  return hasUntagged ? [{ value: UNTAGGED_TAG, label: 'Untagged' }, ...byUse] : byUse;
}

/** Every known tag, sorted: the dataset's own, then those already put on the items. */
export function getReviewTagVocabulary(datasetTags: string[], items: Tagged[]): string[] {
  return [...new Set([...datasetTags, ...items.flatMap(item => item.tags)])].sort();
}

/** The item's tags with `tags` added, each once. */
export function mergeTags(item: Tagged, tags: string[]): string[] {
  return [...new Set([...item.tags, ...tags])];
}
