import { KnowledgeScopeDeleteTooLargeError, MAX_KNOWLEDGE_DELETE_PAGES } from '../storage/domains/knowledge/pages';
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
        if (pages.length > MAX_KNOWLEDGE_DELETE_PAGES) throw new KnowledgeScopeDeleteTooLargeError(input.scope);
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
  const seen = new Set(byId.keys());
  let deleted = 0;
  while (remaining.length) {
    const pending = new Set(remaining.map(page => page.id));
    const result = await storage.deleteScopeChunk({
      address: input.scope,
      scopeId: scope.id,
      remaining: remaining.map(({ id, version, parentId, scopeId, isScope }) => ({
        id,
        version,
        parentId,
        scopeId,
        isScope,
      })),
      known: [...seen].filter(id => !pending.has(id)),
      maxNew: MAX_KNOWLEDGE_DELETE_PAGES - seen.size,
      deletedBy,
    });
    for (const id of [...result.found, ...result.kept]) {
      seen.add(id);
      kept.add(id);
    }
    const deletedIds = new Set(result.deleted);
    const chunk = remaining.filter(page => deletedIds.has(page.id));
    const vectorIds = [...result.notes.map(note => `note:${note.id}`), ...result.itemRefs.map(ref => `item:${ref}`)];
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
