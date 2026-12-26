import type { KnowledgeStorage } from './base';
import { knowledgeLimits, scopePublished } from './pages';
import type { KnowledgePage, KnowledgeReadScope } from './pages';

export interface KnowledgePageRefs {
  /** Page id → the ref `knowledge_read` accepts: the scope address, `<scope>#<key>/<key>…`, or the page id. */
  refs: Map<string, string>;
  /** Scope page id → scope address, for every readable home scope reached. */
  scopes: Map<string, string>;
}

/**
 * The full ref of each page, in the form a page ref resolves: a scope page's address, an ordinary
 * page's key path from its scope (`docs:acme#guides/cli`), or its id when a page on that path has
 * no key or an ancestor can't be read. Fetch missing chains together where supported, otherwise one
 * level at a time, under the same read scope.
 * @internal
 */
export async function knowledgePageRefs(
  storage: KnowledgeStorage,
  read: KnowledgeReadScope,
  pages: KnowledgePage[],
  authorizedParents?: WeakMap<KnowledgePage, KnowledgePage[]>,
): Promise<KnowledgePageRefs> {
  const refs = new Map<string, string>();
  const scopes = new Map<string, string>();
  if (pages.length === 0) return { refs, scopes };
  const known = new Map(pages.map(page => [page.id, page]));
  for (const page of pages) for (const parent of authorizedParents?.get(page) ?? []) known.set(parent.id, parent);
  for (let level = 0; level <= knowledgeLimits(storage).pageDepth; level++) {
    const missing = new Set<string>();
    for (const page of known.values()) {
      if (!page.isScope && page.parentId && !known.has(page.parentId)) missing.add(page.parentId);
      if (!page.isScope && !known.has(page.scopeId)) missing.add(page.scopeId);
    }
    if (missing.size === 0) break;
    if (storage.getPageChains) {
      const chains = await storage.getPageChains({ ids: [...missing], read });
      for (const chain of Object.values(chains)) {
        for (const ancestor of chain) {
          // Unlike getPages, chains include deleted rows. Keep supplied page snapshots authoritative.
          if (known.has(ancestor.id) || ancestor.deletedAt) break;
          known.set(ancestor.id, ancestor);
        }
      }
      break;
    }
    const found = await storage.getPages({ ids: [...missing], read });
    if (found.length === 0) break;
    for (const page of found) known.set(page.id, page);
  }
  for (const page of known.values())
    if (page.isScope && page.address && scopePublished(page, read)) scopes.set(page.id, page.address);
  for (const page of pages) {
    const path: string[] = [];
    let current: KnowledgePage | undefined = page;
    while (current && !current.isScope && current.key) {
      path.unshift(current.key);
      current = current.parentId ? known.get(current.parentId) : undefined;
    }
    const address = current?.isScope ? scopes.get(current.id) : undefined;
    refs.set(page.id, address ? (path.length > 0 ? `${address}#${path.join('/')}` : address) : page.id);
  }
  return { refs, scopes };
}
