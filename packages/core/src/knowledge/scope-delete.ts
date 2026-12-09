import { KnowledgeConflictError, KnowledgeNotFoundError } from '../storage/domains/knowledge/base';
import { MAX_KNOWLEDGE_DELETE_CHUNK_PAGES, MAX_KNOWLEDGE_DELETE_PAGES } from '../storage/domains/knowledge/pages';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import type { KnowledgePageTreeHost } from './page-trees';

export interface KnowledgeDeleteScopeInput {
  scope: string;
  expectedPages: number;
  deletedBy: string;
}

/** Host-only count-confirmed deletion; child scopes and their ancestors survive. */
export async function deleteKnowledgeScope(host: KnowledgePageTreeHost, input: KnowledgeDeleteScopeInput) {
  if (!Number.isSafeInteger(input.expectedPages) || input.expectedPages < 0) {
    throw new Error('expectedPages must be a non-negative safe integer');
  }
  const storage = await host.getStorage();
  const [scope] = await storage.getScopesByAddress([input.scope]);
  if (!scope) throw new KnowledgeNotFoundError('scope', input.scope);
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
    throw new Error(
      `Scope has ${remaining.length} eligible pages, not ${input.expectedPages}; confirm the current count`,
    );
  }
  let deleted = 0;
  while (remaining.length) {
    const chunk = remaining.slice(0, MAX_KNOWLEDGE_DELETE_CHUNK_PAGES);
    const noteIds = await storage.transaction(async tx => {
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
      const notes: string[] = [];
      const items: string[] = [];
      for (const page of chunk) {
        if (tx.sequences && (await tx.sequences.getSequence({ pageId: page.id }))) {
          let itemCursor: string | undefined;
          do {
            const batch = await tx.sequences.listItems({
              sequenceId: page.id,
              read: 'all',
              limit: 500,
              cursor: itemCursor,
            });
            items.push(...batch.items.map(item => `item:${page.id}/${item.id}`));
            itemCursor = batch.nextCursor ?? undefined;
          } while (itemCursor);
        }
        let cursor: string | undefined;
        do {
          const batch = await tx.listNotes({ pageId: page.id, read: 'all', cursor, limit: 500 });
          for (const note of batch.notes) {
            notes.push(note.id);
            await tx.removeNote({ id: note.id, deletedBy: input.deletedBy, provenance: { author: input.deletedBy } });
          }
          cursor = batch.nextCursor;
        } while (cursor);
        const target = { id: page.id, expectedVersion: page.version, deletedBy: input.deletedBy };
        if (page.isScope) await tx.retireScope(target);
        else await tx.deletePage(target);
      }
      return [...notes.map(id => `note:${id}`), ...items];
    });
    deleted += chunk.length;
    remaining.splice(0, chunk.length);
    if (host.semantic) {
      try {
        for (const page of chunk) await host.semantic.removePage(page.id);
        await host.semantic.remove(noteIds);
      } catch (error) {
        host.warn?.(`Scope vector cleanup failed; deleted content stays hidden: ${String(error)}`);
      }
    }
  }
  return { scope: input.scope, scopeId: scope.id, deletedBy: input.deletedBy, deleted, kept: kept.size };
}
