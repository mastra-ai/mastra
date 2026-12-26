import type { KnowledgePagePayload } from '../pageTypes';

/** What kind of page this is, as every surface names it: graph circle, tooltip card, side panel and tree. */
export function pageKindLabel(page: KnowledgePagePayload): string {
  if (page.isScope) return page.displayLabel ?? 'Scope';
  if (page.sequence) return page.sequence.orderBy === 'timeline' ? 'Timeline' : 'Ordered';
  if (page.function) return 'Function';
  return 'Page';
}

/** `21 items` for a sequence whose server counted its items; null otherwise. */
export function sequenceItemCountLabel(page: KnowledgePagePayload): string | null {
  const count = page.isScope ? undefined : page.sequence?.itemCount;
  if (count === undefined) return null;
  return `${count} ${count === 1 ? 'item' : 'items'}`;
}
