import { matchesKnowledgeProperties } from '@internal/core/knowledge-compat';
import type {
  SearchKnowledgePagesInput,
  KnowledgePage,
  KnowledgePageSearchHit,
  KnowledgePageStore,
  KnowledgeReadScope,
  KnowledgeSequenceItemRecord,
} from '../storage';
import { scopedPage } from './explorer-pages';
import { pageDigest, noteDigest } from './semantic';
import type { KnowledgeSemanticCandidate } from './semantic';

export type SearchHit =
  | KnowledgePageSearchHit
  | { type: 'item'; item: KnowledgeSequenceItemRecord; page: KnowledgePage };

const RRF_K = 60;
const hitKey = (hit: SearchHit) =>
  hit.type === 'page' ? `page:${hit.page.id}` : hit.type === 'note' ? `note:${hit.note.id}` : `item:${hit.item.id}`;

/** Reciprocal rank fusion of ranked lists, best `max` first. */
export function fuse<T extends SearchHit>(lists: T[][], max: number): T[] {
  const fused = new Map<string, { hit: T; score: number }>();
  for (const list of lists) {
    list.forEach((hit, rank) => {
      const key = hitKey(hit);
      const item = fused.get(key) ?? { hit, score: 0 };
      if (hit.type === 'item' && item.hit.type === 'item' && hit.item.version > item.hit.item.version) {
        item.hit = hit;
      }
      item.score += 1 / (RRF_K + rank + 1);
      fused.set(key, item);
    });
  }
  return [...fused.values()]
    .sort((a, b) => b.score - a.score)
    .slice(0, max)
    .map(item => item.hit);
}

/** Re-read vector candidates under the caller's scope before they can take a result slot. */
export async function readSemanticPageHit(
  store: KnowledgePageStore,
  candidate: KnowledgeSemanticCandidate,
  read: KnowledgeReadScope,
  scopeIds?: string[],
  properties?: SearchKnowledgePagesInput['properties'],
): Promise<KnowledgePageSearchHit | null> {
  if (candidate.kind === 'item') return null;
  const inScope = (page: KnowledgePage) =>
    (!scopeIds || scopeIds.includes(page.scopeId)) && matchesKnowledgeProperties(page.properties, properties);
  if (candidate.kind === 'page') {
    const page = await store.getPage({ id: candidate.id, read });
    return page && !page.deletedAt && !page.isScope && inScope(page) && pageDigest(page) === candidate.digest
      ? { type: 'page', page: scopedPage(page, read) }
      : null;
  }
  const note = await store.getNote({ id: candidate.id, read });
  if (!note || note.deletedAt || noteDigest(note) !== candidate.digest) return null;
  const page = await store.getPage({ id: note.pageId, read });
  return page && !page.deletedAt && inScope(page) ? { type: 'note', page: scopedPage(page, read), note } : null;
}
