import {
  KnowledgeUnsupportedCapabilityError,
  knowledgeScopeReadable,
  MAX_KNOWLEDGE_PAGE_DEPTH,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
} from '../storage/domains/knowledge';
import type { KnowledgePage, KnowledgeReadScope } from '../storage/domains/knowledge';
import type { KnowledgeRun } from './run';

/** A scope is an independent entry point, even when it has a tree parent. */
export async function canReadKnowledgePage(run: KnowledgeRun, page: KnowledgePage): Promise<boolean> {
  if (page.deletedAt) return false;
  if (page.isScope) return knowledgeScopeReadable(page, run.read);
  if (!page.parentId) return false;
  const parents = await run.storage.getPageParents({ parentId: page.parentId, read: run.directRead });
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
    const source = await run.storage.getPage({ id: edge.sourceId, read: run.directRead });
    if (!source || source.mergedInto || !(await run.canReadPage(source))) continue;
    const target = await run.storage.getPage({ id: edge.targetId, read: run.directRead });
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

export function scopePublished(scope: KnowledgePage, read: KnowledgeReadScope) {
  if (read === 'all' || !read.scopeDiscovery) return true;
  const { routed, legacy, published } = read.scopeDiscovery;
  return (
    published.includes(scope.id) ||
    legacy.includes(scope.address!) ||
    !(routed.includes(scope.address!) || routed.includes(scope.declaration!))
  );
}

/** Resolve candidates before installing the ceiling: resolving a parent must not depend on output order. */
export async function projectKnowledgePages(run: KnowledgeRun) {
  const { storage, read, runtime } = run;
  if (!storage.getCapabilities().pageProjectionsV1) throw new KnowledgeUnsupportedCapabilityError('page projections');
  if (!runtime.hasRoutes() && storage.usePlainPageFilter?.(read)) return;
  const entries = await publishedEntries(run);
  const ids = new Set<string>();
  let cursor: string | undefined;
  do {
    const batch = await storage.listPages({ read, cursor, limit: MAX_KNOWLEDGE_PAGE_LIST_LIMIT });
    for (const page of batch.pages) {
      if (!(await run.canReadPage(page))) continue;
      if (
        runtime.hasRoutes() &&
        runtime.requiresRoute((await run.scopeOf(page)).address!) &&
        !reached(run, entries, page)
      )
        continue;
      ids.add(page.id);
    }
    cursor = batch.nextCursor;
  } while (cursor);
  read.visiblePageIds = [...ids];
  if (runtime.hasRoutes()) {
    const { declarations, concrete } = runtime.compiled;
    const rules = [...declarations, ...concrete] as const;
    read.scopeDiscovery = {
      routed: rules.filter(([, entry]) => entry.declaration.discovery === 'routes').map(([key]) => key),
      legacy: [...concrete].filter(([, entry]) => entry.declaration.discovery === 'legacy').map(([key]) => key),
      published: [...entries.keys()],
    };
  }
}
