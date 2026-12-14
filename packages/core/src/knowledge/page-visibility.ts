import {
  KnowledgeUnsupportedCapabilityError,
  knowledgeScopeReadable,
  MAX_KNOWLEDGE_PAGE_DEPTH,
} from '../storage/domains/knowledge';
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

/** Compute a fresh forward closure. A readable ID in a routed scope is never a traversal seed. */
export async function publishedEntries(run: KnowledgeRun) {
  const entries = new Map<string, KnowledgePage>();
  if (!run.runtime.hasRoutes()) return entries;
  const routes = run.storage.routes;
  if (!routes) throw new KnowledgeUnsupportedCapabilityError('discovery routes');
  const edges = await routes.list();
  const pending = [];
  for (const edge of edges) {
    const source = await run.storage.getPage({ id: edge.sourceId, read: run.read });
    if (!source || source.mergedInto || !(await run.canReadPage(source))) continue;
    const target = await run.storage.getPage({ id: edge.targetId, read: run.read });
    if (!target || target.mergedInto || !(await run.canReadPage(target))) continue;
    const home = await run.scopeOf(source);
    pending.push({ source, target, seed: !run.runtime.requiresRoute(home.address!) });
  }
  for (let level = 0; level < MAX_KNOWLEDGE_PAGE_DEPTH; level++) {
    const next = pending.filter(
      ({ source, target, seed }) => !entries.has(target.id) && (seed || reached(run, entries, source)),
    );
    if (!next.length) break;
    for (const { target } of next) entries.set(target.id, target);
  }
  return entries;
}

function reached(run: KnowledgeRun, entries: Map<string, KnowledgePage>, page: KnowledgePage) {
  return entries.has(page.id) || run.authorizedParents.get(page)?.some(parent => entries.has(parent.id)) === true;
}

export async function discoverable(run: KnowledgeRun, page: KnowledgePage) {
  if (!(await run.canReadPage(page))) return false;
  if (!run.runtime.hasRoutes() || !run.runtime.requiresRoute((await run.scopeOf(page)).address!)) return true;
  return reached(run, await publishedEntries(run), page);
}
