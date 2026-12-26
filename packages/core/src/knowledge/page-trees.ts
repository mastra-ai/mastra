import { KnowledgeConflictError } from '../storage/domains/knowledge/base';
import type { KnowledgeStorage } from '../storage/domains/knowledge/base';
import { MAX_KNOWLEDGE_DELETE_CHUNK_PAGES, MAX_KNOWLEDGE_DELETE_PAGES } from '../storage/domains/knowledge/pages';
import type { KnowledgePage } from '../storage/domains/knowledge/pages';
import {
  knowledgeSubtree,
  MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES,
  refreshKnowledgeLinksTo,
  syncKnowledgePageBodyLinks,
  updateKnowledgeLinks,
} from './links';
import { placementGuard } from './page-visibility';
import type { KnowledgeRun } from './run';
import type { KnowledgeScopeRuntime } from './scope-runtime';
import type { KnowledgeSemanticIndex } from './semantic';
import { KnowledgeToolInputError } from './tool-input-error';

/** What a delete with children needs from its Knowledge. @internal */
export interface KnowledgePageTreeHost {
  runtime: KnowledgeScopeRuntime;
  getStorage(): Promise<KnowledgeStorage>;
  semantic?: KnowledgeSemanticIndex;
  warn?: (message: string) => void;
}

/** @internal */
export interface KnowledgePageTreeDelete {
  run?: KnowledgeRun;
  /** The live page whose subtree goes with it. */
  page: KnowledgePage;
  /** The root's version as the caller read it. */
  expectedVersion: number;
  /** How many pages the caller expects to delete, the root included. */
  expectedPages: number;
  deletedBy: string;
}

/** The refusal for a page with child pages, naming how many pages a delete with children would take. @internal */
export async function knowledgePageHasChildrenMessage(
  storage: KnowledgeStorage,
  page: KnowledgePage,
  label = `"${page.name}"`,
  run?: KnowledgeRun,
): Promise<string> {
  const tree = await knowledgeSubtree(storage, page, MAX_KNOWLEDGE_DELETE_PAGES);
  if (run) await placementGuard(storage, run.runtime, page, { run, tree });
  const count = tree.length;
  if (count > MAX_KNOWLEDGE_DELETE_PAGES) return tooLarge(page);
  return `${label} has child pages: ${count} pages with it. To delete them all, pass withChildren: true and expectedPages: ${count}.`;
}

function tooLarge(page: KnowledgePage): string {
  return `"${page.name}" has more than ${MAX_KNOWLEDGE_DELETE_PAGES} pages with it; one delete takes at most ${MAX_KNOWLEDGE_DELETE_PAGES} pages. Delete parts of it first.`;
}

/** Every page of the subtree, root first, refused past the cap or at a count other than `expectedPages`. */
function checkCount(pages: KnowledgePage[], input: KnowledgePageTreeDelete) {
  if (pages.length > MAX_KNOWLEDGE_DELETE_PAGES)
    throw new KnowledgeToolInputError('KNOWLEDGE_BULK_DELETE_TOO_LARGE', tooLarge(input.page));
  if (pages.length !== input.expectedPages) {
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_BULK_DELETE_COUNT_MISMATCH',
      `"${input.page.name}" has ${pages.length} pages with it now, not ${input.expectedPages}; read it again and pass expectedPages: ${pages.length}.`,
    );
  }
}

/** Refuses the tree when a scope page sits under one of its pages: no store deletes a scope page. */
async function refuseChildScopes(storage: KnowledgeStorage, pages: KnowledgePage[], run?: KnowledgeRun): Promise<void> {
  for (let start = 0; start < pages.length; start += MAX_KNOWLEDGE_DELETE_CHUNK_PAGES) {
    const chunk = pages.slice(start, start + MAX_KNOWLEDGE_DELETE_CHUNK_PAGES);
    const counts = await storage.countChildScopes({ parentIds: chunk.map(page => page.id), read: 'all' });
    const parent = chunk.find(page => counts[page.id]);
    if (!parent) continue;
    if (run) throw new Error('Cannot delete this subtree.');
    const [scope] = (await storage.listChildScopes({ parentId: parent.id, read: 'all', limit: 1 })).pages;
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_SCOPE_PAGE_FIXED',
      `"${parent.name}" has a scope under it ("${scope?.name ?? '?'}"); a scope page can't be deleted, so move that scope out first.`,
    );
  }
}

/**
 * Refuses the next chunk when a page still to delete has changed since the tree was read: a page
 * moved out of the tree takes its subtree with it, and those pages' own versions don't change.
 * Locks the pages first where the store locks rows, so the check holds until the chunk commits.
 */
async function checkRemaining(store: KnowledgeStorage, remaining: KnowledgePage[], versions: Map<string, number>) {
  const ids = remaining.map(page => page.id);
  await store.lockPages(ids);
  const now = new Map((await store.getPages({ ids, read: 'all' })).map(page => [page.id, page]));
  for (const page of remaining) {
    const current = now.get(page.id);
    if (!current || current.version !== versions.get(page.id) || current.parentId !== page.parentId) {
      throw new KnowledgeConflictError(page.id);
    }
  }
}

/**
 * Deletes a page and every page under it, deepest first, when the subtree holds exactly
 * `expectedPages` pages (at most {@link MAX_KNOWLEDGE_DELETE_PAGES}) and none is declared in config.
 * Pages go in chunks of {@link MAX_KNOWLEDGE_DELETE_CHUNK_PAGES}, each in its own transaction where
 * the store has them (one page at a time elsewhere). A failed chunk stops the delete: the chunks before
 * it stay deleted and, on a store with transactions, the failed chunk deletes nothing of its own (on
 * others, the pages it deleted before the failure stay deleted and are counted). Since children go
 * before their parents, every page left still has its parent. The error says how many were deleted
 * and the `expectedPages` that finishes it in a second call. Before each chunk, every page still to
 * delete must be where and as it was read, so a page moved out of the tree meanwhile stops the delete
 * instead of losing the pages under it. A tree with a scope page under it is refused up front.
 * The deleted pages lose their vectors and pins, and links to them are re-resolved. Shared by the
 * host and the `knowledge_page` tool; access is the caller's to check.
 * @internal
 */
export async function deleteKnowledgePageTree(
  host: KnowledgePageTreeHost,
  input: KnowledgePageTreeDelete,
): Promise<KnowledgePage[]> {
  const storage = await host.getStorage();
  // The root goes in the last chunk; check its version now so a stale read deletes nothing.
  const root = await storage.getPage({ id: input.page.id, read: 'all' });
  if (!root || root.deletedAt || root.version !== input.expectedVersion) {
    throw new KnowledgeConflictError(input.page.id);
  }
  const pages = await knowledgeSubtree(storage, input.page, MAX_KNOWLEDGE_DELETE_PAGES);
  const guard = await placementGuard(storage, host.runtime, input.page, { run: input.run, tree: pages });
  checkCount(pages, input);
  const byId = new Map(guard?.rows.map(row => [row.id, row]));
  const pathGuard = (page: KnowledgePage) => {
    if (!guard) return;
    const rows = [];
    let row = byId.get(page.id);
    while (row) {
      rows.push(row);
      if (row.id === page.scopeId) return { rows, descendants: 0 };
      if (rows.length > byId.size || !row.parentId) break;
      row = byId.get(row.parentId);
    }
    throw new KnowledgeConflictError(page.id);
  };
  for (const page of pages) {
    const template = await host.runtime.templatePageRef(page);
    if (template)
      throw new KnowledgeToolInputError(
        'KNOWLEDGE_DECLARED_PAGE_FIXED',
        `"${template}" is declared in config; change the scope's pages to remove it.`,
      );
  }
  await refuseChildScopes(storage, pages, input.run);
  const versions = new Map(
    pages.map(page => [page.id, page.id === input.page.id ? input.expectedVersion : page.version]),
  );

  // Breadth-first puts every page after its parent, so the reverse deletes children first.
  const order = pages.reverse();
  const transactional = storage.getCapabilities().supportsTransactions;
  const deleted: KnowledgePage[] = [];
  try {
    for (let start = 0; start < order.length; start += MAX_KNOWLEDGE_DELETE_CHUNK_PAGES) {
      const chunk = order.slice(start, start + MAX_KNOWLEDGE_DELETE_CHUNK_PAGES);
      const remove = async (store: KnowledgeStorage, into: KnowledgePage[]) => {
        await checkRemaining(store, order.slice(start), versions);
        for (const page of chunk) {
          into.push(
            await store.deletePage({
              guard: pathGuard(page),
              id: page.id,
              expectedVersion: versions.get(page.id)!,
              deletedBy: input.deletedBy,
            }),
          );
        }
        return into;
      };
      // A store's deletePage refuses a page that still has live children, so a page added under
      // the tree since the count stops the delete instead of being left without its parent.
      if (transactional) deleted.push(...(await storage.transaction(view => remove(view, []))));
      else await remove(storage, deleted);
    }
  } catch (error) {
    if (!deleted.length) throw error;
    await afterDelete(host, storage, deleted);
    const left = input.expectedPages - deleted.length;
    throw new KnowledgeToolInputError(
      'KNOWLEDGE_BULK_DELETE_INCOMPLETE',
      `Deleted ${deleted.length} of ${input.expectedPages} pages under "${input.page.name}", then stopped: ${(error as Error).message}. The rest of the tree is whole; to delete it, call again with expectedPages: ${left}.`,
    );
  }
  await afterDelete(host, storage, deleted);
  return deleted;
}

async function afterDelete(host: KnowledgePageTreeHost, storage: KnowledgeStorage, deleted: KnowledgePage[]) {
  if (host.semantic) {
    for (const page of deleted) {
      try {
        await host.semantic.removePage(page.id);
      } catch (error) {
        host.warn?.(
          `Knowledge semantic index removal failed; the removed content may keep its vectors, but search skips content that no longer exists: ${String(error)}`,
        );
      }
    }
  }
  await updateKnowledgeLinks(host.warn, async () => {
    for (const page of deleted) await syncKnowledgePageBodyLinks(storage, page);
    await refreshKnowledgeLinksTo(storage, deleted, { maxSources: MAX_KNOWLEDGE_TREE_LINK_REFRESH_SOURCES });
  });
}
