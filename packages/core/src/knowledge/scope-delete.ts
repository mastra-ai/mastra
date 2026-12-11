import { KnowledgeConflictError } from '../storage/domains/knowledge/base';
import { MAX_KNOWLEDGE_DELETE_PAGES } from '../storage/domains/knowledge/pages';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import {
  MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES,
  refreshKnowledgeLinksTo,
  syncKnowledgePageBodyLinks,
  updateKnowledgeLinks,
} from './links';
import type { KnowledgePageTreeHost } from './page-trees';

export interface KnowledgeDeleteScopeInput {
  scope: string;
  expectedScopeId?: string;
  expectedPages: number;
  author?: string;
}

/** Host-only count-confirmed deletion; child scopes and their ancestors survive. */
export async function deleteKnowledgeScope(host: KnowledgePageTreeHost, input: KnowledgeDeleteScopeInput) {
  if (!Number.isSafeInteger(input.expectedPages) || input.expectedPages < 0) {
    throw new Error('expectedPages must be a non-negative safe integer');
  }
  const deletedBy = input.author ?? 'host';
  const storage = await host.getStorage();
  const [scope] = await storage.getScopesByAddress([input.scope]);
  if (!scope)
    return { status: 'refused' as const, reason: 'scope_missing' as const, expectedPages: input.expectedPages };
  if (input.expectedScopeId !== undefined && scope.id !== input.expectedScopeId) {
    return { status: 'refused' as const, reason: 'scope_changed' as const, expectedPages: input.expectedPages };
  }
  const pages: KnowledgePage[] = [scope];
  for (let index = 0; index < pages.length; index++) {
    for (const list of ['listChildPages', 'listChildScopes'] as const) {
      let cursor: string | undefined;
      do {
        const result = await storage[list]({ parentId: pages[index]!.id, read: 'all', cursor, limit: 500 });
        pages.push(...result.pages);
        if (pages.length > MAX_KNOWLEDGE_DELETE_PAGES) throw new Error('Scope exceeds the deletion page limit');
        cursor = result.nextCursor;
      } while (cursor);
    }
  }
  const byId = new Map(pages.map(page => [page.id, page]));
  const kept = new Set<string>();
  for (const page of pages) {
    if (page.scopeId === scope.id && !page.isScope) continue;
    if (page.id === scope.id) continue;
    let current: KnowledgePage | undefined = page;
    while (current && !kept.has(current.id)) {
      kept.add(current.id);
      current = current.parentId ? byId.get(current.parentId) : undefined;
    }
  }
  const remaining = pages.filter(page => !kept.has(page.id)).reverse();
  if (remaining.length !== input.expectedPages) {
    return {
      status: 'refused' as const,
      reason: 'count_changed' as const,
      expectedPages: input.expectedPages,
      actualPages: remaining.length,
    };
  }
  let deleted = 0;
  while (remaining.length) {
    const { chunk, vectorIds } = await storage.transaction(async tx => {
      await tx.lockScopeDeletion({ address: input.scope, scopeId: scope.id });
      await tx.lockPages(remaining.map(page => page.id));
      const current = new Map(
        (await tx.getPages({ ids: remaining.map(page => page.id), read: 'all' })).map(page => [page.id, page]),
      );
      for (const page of remaining) {
        const now = current.get(page.id);
        if (
          !now ||
          now.deletedAt ||
          now.version !== page.version ||
          now.parentId !== page.parentId ||
          now.scopeId !== page.scopeId
        ) {
          throw new KnowledgeConflictError(page.id);
        }
      }
      // Writers can add children after confirmation. Keep those children and their original
      // ancestors instead of aborting the whole delete or orphaning the new content.
      const candidates = remaining.slice(0, 500);
      const live = [...candidates];
      for (let index = 0; index < live.length; index++) {
        for (const list of ['listChildPages', 'listChildScopes'] as const) {
          let cursor: string | undefined;
          do {
            const result = await tx[list]({ parentId: live[index]!.id, read: 'all', cursor, limit: 500 });
            for (const child of result.pages) {
              if (byId.has(child.id)) continue;
              byId.set(child.id, child);
              if (byId.size > MAX_KNOWLEDGE_DELETE_PAGES) throw new Error('Scope exceeds the deletion page limit');
              live.push(child);
              let ancestor: KnowledgePage | undefined = child;
              while (ancestor && !kept.has(ancestor.id)) {
                kept.add(ancestor.id);
                ancestor = ancestor.parentId ? byId.get(ancestor.parentId) : undefined;
              }
            }
            cursor = result.nextCursor;
          } while (cursor);
        }
      }
      const chunk = candidates.filter(page => !kept.has(page.id));
      const notes: string[] = [];
      const items: string[] = [];
      for (const page of chunk) {
        if (tx.sequences && (await tx.sequences.getSequence({ pageId: page.id }))) {
          let itemCursor: string | undefined;
          do {
            const batch = await tx.sequences.listItems({
              sequenceId: page.id,
              read: 'all',
              limit: 100,
              cursor: itemCursor,
            });
            items.push(...batch.items.map(item => `item:${page.id}/${item.id}`));
            itemCursor = batch.nextCursor ?? undefined;
          } while (itemCursor);
        }
        const pageNotes: string[] = [];
        let cursor: string | undefined;
        do {
          const batch = await tx.listNotes({ pageId: page.id, read: 'all', cursor, limit: 500 });
          pageNotes.push(...batch.notes.map(note => note.id));
          cursor = batch.nextCursor;
        } while (cursor);
        for (const id of pageNotes) {
          await tx.removeNote({ id, deletedBy, provenance: { author: deletedBy } });
        }
        notes.push(...pageNotes);
        const target = { id: page.id, expectedVersion: page.version, deletedBy };
        if (page.isScope) await tx.retireScope(target);
        else await tx.deletePage(target);
      }
      return { chunk, vectorIds: [...notes.map(id => `note:${id}`), ...items] };
    });
    deleted += chunk.length;
    await updateKnowledgeLinks(host.warn, async () => {
      for (const page of chunk) await syncKnowledgePageBodyLinks(storage, { ...page, deletedAt: new Date() });
      await refreshKnowledgeLinksTo(storage, chunk, { maxSources: MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES });
    });
    const processed = new Set(chunk.map(page => page.id));
    for (let index = remaining.length - 1; index >= 0; index--) {
      if (processed.has(remaining[index]!.id) || kept.has(remaining[index]!.id)) remaining.splice(index, 1);
    }
    // In-flight embeddings can finish after cleanup and leave orphan vectors. Search re-reads
    // stored content, so these vectors cost storage but cannot restore deleted content.
    if (host.semantic) {
      try {
        for (const page of chunk) await host.semantic.removePage(page.id);
        await host.semantic.remove(vectorIds);
      } catch (error) {
        host.warn?.(`Scope vector cleanup failed; deleted content stays hidden: ${String(error)}`);
      }
    }
  }
  return {
    status: 'completed' as const,
    scope: input.scope,
    scopeId: scope.id,
    deletedBy,
    deleted,
    kept: kept.size,
  };
}
