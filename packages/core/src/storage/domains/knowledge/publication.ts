import type { KnowledgePageRoute } from './pages';

/** Each reached entry needs at least one of its original forward edges. */
export function stillPublished(groups: KnowledgePageRoute[][], live: ReadonlyMap<string, KnowledgePageRoute>) {
  return groups.every(group =>
    group.some(edge => {
      const current = live.get(edge.id);
      return current?.sourceId === edge.sourceId && current.targetId === edge.targetId;
    }),
  );
}
