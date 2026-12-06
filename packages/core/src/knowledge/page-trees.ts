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
import type { KnowledgeScopeRuntime } from './scope-runtime';
import type { KnowledgeSemanticIndex } from './semantic';

/** What a delete with children needs from its Knowledge. @internal */
export interface KnowledgePageTreeHost {
  runtime: KnowledgeScopeRuntime;
  getStorage(): Promise<KnowledgeStorage>;
  semantic?: KnowledgeSemanticIndex;
  warn?: (message: string) => void;
}

/** @internal */
export interface KnowledgePageTreeDelete {
  /** The live page whose subtree goes with it. */
  page: KnowledgePage;
  /** The root's version as the caller read it. */
  expectedVersion: number;
  /** How many pages the caller expects to delete, the root included. */
  expectedPages: number;
  deletedBy: string;
}

/** The refusal for a page with child pages, naming how many pages a delete with children would take. @internal */
export async function knowledgePageHasChildrenMessage(storage: KnowledgeStorage, page: KnowledgePage): Promise<string> {
  const count = (await knowledgeSubtree(storage, page, MAX_KNOWLEDGE_DELETE_PAGES)).length;
  if (count > MAX_KNOWLEDGE_DELETE_PAGES) return tooLarge(page);
  return `"${page.name}" has child pages: ${count} pages with it. To delete them all, pass withChildren: true and expectedPages: ${count}.`;
}

function tooLarge(page: KnowledgePage): string {
  return `"${page.name}" has more than ${MAX_KNOWLEDGE_DELETE_PAGES} pages with it; one delete takes at most ${MAX_KNOWLEDGE_DELETE_PAGES} pages. Delete parts of it first.`;
}

/** Every page of the subtree, root first, refused past the cap or at a count other than `expectedPages`. */
async function countedSubtree(storage: KnowledgeStorage, input: KnowledgePageTreeDelete): Promise<KnowledgePage[]> {
  const pages = await knowledgeSubtree(storage, input.page, MAX_KNOWLEDGE_DELETE_PAGES);
  if (pages.length > MAX_KNOWLEDGE_DELETE_PAGES) throw new Error(tooLarge(input.page));
  if (pages.length !== input.expectedPages) {
    throw new Error(
      `"${input.page.name}" has ${pages.length} pages with it now, not ${input.expectedPages}; read it again and pass expectedPages: ${pages.length}.`,
    );
  }
  return pages;
}

/**
 * Deletes a page and every page under it, deepest first, when the subtree holds exactly
 * `expectedPages` pages (at most {@link MAX_KNOWLEDGE_DELETE_PAGES}) and none is declared in config.
 * Pages go in chunks of {@link MAX_KNOWLEDGE_DELETE_CHUNK_PAGES}, each in its own transaction where
 * the store has them (one page at a time elsewhere). A failed chunk deletes nothing of its own and
 * stops the delete: the chunks before it stay deleted, and since children go before their parents,
 * every page left still has its parent. The error says how many were deleted and the `expectedPages`
 * that finishes it in a second call. The root goes last, so its `expectedVersion` still holds then.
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
  const pages = await countedSubtree(storage, input);
  for (const page of pages) {
    const template = await host.runtime.templatePageRef(page);
    if (template) throw new Error(`"${template}" is declared in config; change the scope's pages to remove it.`);
  }

  // Breadth-first puts every page after its parent, so the reverse deletes children first.
  const order = pages.reverse();
  const transactional = storage.getCapabilities().supportsTransactions;
  const deleted: KnowledgePage[] = [];
  try {
    for (let start = 0; start < order.length; start += MAX_KNOWLEDGE_DELETE_CHUNK_PAGES) {
      const chunk = order.slice(start, start + MAX_KNOWLEDGE_DELETE_CHUNK_PAGES);
      const remove = async (store: KnowledgeStorage, into: KnowledgePage[]) => {
        for (const page of chunk) {
          into.push(
            await store.deletePage({
              id: page.id,
              expectedVersion: page.id === input.page.id ? input.expectedVersion : page.version,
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
    throw new Error(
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
