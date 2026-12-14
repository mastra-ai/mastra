import { knowledgeScopeReadable, MAX_KNOWLEDGE_PAGE_DEPTH } from '../storage/domains/knowledge';
import type { KnowledgePage } from '../storage/domains/knowledge';
import type { KnowledgeRun } from './run';

/** A scope is an independent entry point, even when it has a tree parent. */
export async function canReadKnowledgePage(run: KnowledgeRun, page: KnowledgePage): Promise<boolean> {
  if (page.deletedAt) return false;
  if (page.isScope) return knowledgeScopeReadable(page, run.read);
  if (!page.parentId) return false;
  const parents = await run.storage.getPageParents({ parentId: page.parentId, read: run.read });
  const home = parents.at(-1);
  if (!home?.isScope || home.id !== page.scopeId || !knowledgeScopeReadable(home, run.read)) return false;
  if (parents.length > MAX_KNOWLEDGE_PAGE_DEPTH) return false;
  const seen = new Set<string>();
  let child = page;
  for (const parent of parents) {
    if (
      child.isScope ||
      seen.has(child.id) ||
      parent.deletedAt ||
      parent.scopeId !== home.id ||
      child.parentId !== parent.id
    )
      return false;
    seen.add(child.id);
    if (child.type && !(await run.runtime.pageRoleOn(run.principals, home, child))) return false;
    child = parent;
  }
  run.authorizedParents.set(page, parents);
  return true;
}
