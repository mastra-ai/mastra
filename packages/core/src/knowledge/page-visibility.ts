import {
  KnowledgeConflictError,
  KnowledgeUnsupportedCapabilityError,
  knowledgeLimits,
  knowledgeScopeReadable,
  MAX_KNOWLEDGE_PAGE_DEPTH,
  MAX_KNOWLEDGE_PAGE_LIST_LIMIT,
} from '../storage/domains/knowledge';
import type {
  KnowledgePagePolicyInput,
  KnowledgePage,
  KnowledgePageRoute,
  KnowledgeStorage,
} from '../storage/domains/knowledge';
import { stillPublished } from '../storage/domains/knowledge/publication';
import { KNOWLEDGE_ROLES } from './declarations';
import { knowledgeSubtree } from './links';
import type { KnowledgeRun } from './run';
import type { KnowledgeScopeRuntime } from './scope-runtime';

interface SnapshotPolicy {
  limit: KnowledgePagePolicyInput['read'];
  /** A missing saved revision denies that record, not every other revision of its schema. */
  invalidRegistrations: ReadonlySet<string>;
  unresolved: Set<string>;
  ids?: Set<string>;
}

/** A scope is an independent entry point, even when it has a tree parent. */
export async function canReadKnowledgePage(
  run: KnowledgeRun,
  page: KnowledgePage,
  ancestry?: KnowledgePage[],
  policy?: SnapshotPolicy,
): Promise<boolean> {
  if (page.deletedAt) return false;
  if (page.isScope) return knowledgeScopeReadable(page, run.read);
  if (!page.parentId) return false;
  const parents = ancestry ?? (await run.storage.getPageParents({ parentId: page.parentId, read: run.directRead }));
  const home = parents.at(-1);
  if (!home?.isScope || home.id !== page.scopeId || !knowledgeScopeReadable(home, run.read)) return false;
  if (policy && !knowledgeScopeReadable(home, policy.limit)) return false;
  if (parents.length > knowledgeLimits(run.storage).pageDepth) return false;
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
    if (policy?.ids && !policy.ids.has(child.id)) return false;
    const edge = policy?.limit.projectionEdges?.[child.id];
    if (edge && (edge.scopeId !== child.scopeId || edge.parentId !== child.parentId)) return false;
    if (child.type) {
      if (policy && (policy.limit.plainPagesOnly || (child.schema && policy.invalidRegistrations.has(child.schema))))
        return false;
      const role = await run.pageRole(home, child, policy?.unresolved);
      if (!role) return false;
      if (policy) run.typedPageRoles.set(child.id, role);
    }
    child = parent;
  }
  run.authorizedParents.set(page, parents);
  return true;
}

function rememberRoute(run: KnowledgeRun, page: KnowledgePage) {
  for (const row of [page, ...(run.authorizedParents.get(page) ?? [])]) {
    const prior = run.routeDependencies.get(row.id);
    if (prior && (prior.parentId !== row.parentId || prior.scopeId !== row.scopeId || prior.version !== row.version))
      throw new KnowledgeConflictError('route placement');
    run.routeDependencies.set(row.id, row);
  }
}

async function verifyRoutes(run: KnowledgeRun) {
  const expected = run.routeDependencies;
  if (!expected.size) return;
  const current = await run.storage.getPages({ ids: [...expected.keys()], read: run.directRead });
  if (
    current.length !== expected.size ||
    current.some(row => {
      const prior = expected.get(row.id);
      return (
        !prior ||
        row.deletedAt ||
        prior.parentId !== row.parentId ||
        prior.scopeId !== row.scopeId ||
        prior.version !== row.version
      );
    })
  )
    throw new KnowledgeConflictError('route placement');
  const live = await run.storage.routes?.list();
  if (!live || !stillPublished(run.publications, new Map(live.map(edge => [edge.id, edge]))))
    throw new KnowledgeConflictError('route publication');
}

/** Compute a fresh forward closure. A readable ID in a routed scope is never a traversal seed. */
export async function publishedEntries(run: KnowledgeRun) {
  if (run.entries) {
    await verifyRoutes(run);
    return run.entries;
  }
  const entries = new Map<string, KnowledgePage>();
  if (!run.runtime.hasRoutes()) return entries;
  const routes = run.storage.routes;
  if (!routes) throw new KnowledgeUnsupportedCapabilityError('discovery routes');
  const edges = [...(await routes.list())].sort((a, b) => a.id.localeCompare(b.id));
  const pending = [];
  for (const edge of edges) {
    const source = await run.storage.getPage({ id: edge.sourceId, read: run.directRead });
    if (!source || source.mergedInto || !(await run.canReadPage(source))) continue;
    const target = await run.storage.getPage({ id: edge.targetId, read: run.directRead });
    if (!target || target.mergedInto || !(await run.canReadPage(target))) continue;
    const home = await run.scopeOf(source);
    pending.push({ edge, source, target, seed: !run.runtime.requiresRoute(home.address!) });
  }
  for (let level = 0; level < MAX_KNOWLEDGE_PAGE_DEPTH; level++) {
    const next = pending.filter(
      ({ source, target, seed }) => !entries.has(target.id) && (seed || reached(run, entries, source)),
    );
    if (!next.length) break;
    const groups = new Map<string, KnowledgePageRoute[]>();
    for (const { edge, source, target } of next) {
      const group = groups.get(target.id) ?? [];
      group.push(edge);
      groups.set(target.id, group);
      rememberRoute(run, source);
      rememberRoute(run, target);
      entries.set(target.id, target);
    }
    run.publications.push(...groups.values());
  }
  run.entries = entries;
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

/** Load each level in bulk. A missing or cyclic chain must never become a shorter authorized path. */
async function batchParents(run: KnowledgeRun, pages: KnowledgePage[]) {
  const { pageDepth } = knowledgeLimits(run.storage);
  const rows = new Map(pages.map(page => [page.id, page]));
  let level = pages;
  for (let depth = 0; depth < pageDepth; depth++) {
    const ids = new Set<string>();
    for (const row of level) if (!row.isScope && row.parentId && !rows.has(row.parentId)) ids.add(row.parentId);
    if (!ids.size) break;
    level = await run.storage.getPages({ ids: [...ids], read: run.directRead });
    for (const row of level) rows.set(row.id, row);
  }
  return (page: KnowledgePage) => {
    const chain: KnowledgePage[] = [];
    let row: KnowledgePage | undefined = page;
    while (row?.parentId && !row.isScope && chain.length < pageDepth) {
      row = rows.get(row.parentId);
      if (row) chain.push(row);
    }
    return chain;
  };
}

async function resolveRemotePolicy(run: KnowledgeRun) {
  const { storage, runtime, read } = run;
  if (!storage.resolvePagePolicy) throw new KnowledgeUnsupportedCapabilityError('remote page policy');
  const { visiblePageIds, projectionEdges, typedPageRoles, policyVersion, restricted } =
    await storage.resolvePagePolicy({
      principals: run.principals,
      read,
      schemaFingerprints: runtime.schemaFingerprints(),
    });
  const invalid = () => new KnowledgeUnsupportedCapabilityError('invalid remote page policy');
  if (
    typeof policyVersion !== 'string' ||
    !policyVersion ||
    !Array.isArray(visiblePageIds) ||
    !projectionEdges ||
    typeof projectionEdges !== 'object' ||
    Array.isArray(projectionEdges) ||
    !typedPageRoles ||
    typeof typedPageRoles !== 'object' ||
    Array.isArray(typedPageRoles)
  )
    throw invalid();
  // Even a scope-only answer must become stale if the service adds a restriction.
  if (restricted === false) {
    read.policyVersion = policyVersion;
    return;
  }
  const visible = new Set(visiblePageIds);
  if (Object.keys(projectionEdges).length !== visible.size) throw invalid();
  for (const id of visible) {
    const edge = projectionEdges[id];
    if (
      typeof id !== 'string' ||
      !edge ||
      typeof edge.scopeId !== 'string' ||
      typeof edge.parentId !== 'string' ||
      (edge.parentId !== edge.scopeId && !visible.has(edge.parentId))
    )
      throw invalid();
  }
  for (const [id, role] of Object.entries(typedPageRoles)) {
    if (!visible.has(id) || !KNOWLEDGE_ROLES.includes(role)) throw invalid();
    run.typedPageRoles.set(id, role);
  }
  Object.assign(read, { visiblePageIds, projectionEdges, policyVersion });
}

/** Resolve candidates before installing the ceiling: resolving a parent must not depend on output order. */
export async function projectKnowledgePages(run: KnowledgeRun, policy?: SnapshotPolicy) {
  const { storage, read, runtime } = run;
  const remote = storage.getCapabilities().remotePagePolicy;
  if (remote && runtime.hasRoutes()) throw new KnowledgeUnsupportedCapabilityError('discovery routes');
  if (!policy && !(await runtime.enforcesPageVisibility(storage))) return;
  if (!policy && !runtime.hasRoutes() && (await storage.usePlainPageFilter?.(read))) return;
  if (remote) return resolveRemotePolicy(run);
  if (policy?.limit.visiblePageIds) policy.ids = new Set(policy.limit.visiblePageIds);
  if (!storage.getCapabilities().pageProjectionsV1) throw new KnowledgeUnsupportedCapabilityError('page projections');
  const entries = await publishedEntries(run);
  const ids = new Set<string>();
  const direct: string[] = [];
  const edges: Record<string, { parentId: string; scopeId: string }> = Object.create(null);
  for (const row of run.routeDependencies.values())
    if (!row.isScope && row.parentId) edges[row.id] = { parentId: row.parentId, scopeId: row.scopeId };
  let cursor: string | undefined;
  do {
    const batch = await storage.listPages({ read, cursor, limit: MAX_KNOWLEDGE_PAGE_LIST_LIMIT });
    const parentsFor = await batchParents(run, batch.pages);
    for (const page of batch.pages) {
      const parents = parentsFor(page);
      if (!(await canReadKnowledgePage(run, page, parents, policy))) continue;
      for (const row of [page, ...(run.authorizedParents.get(page) ?? [])]) {
        if (row.isScope || !row.parentId) continue;
        const prior = edges[row.id];
        if (prior && (prior.parentId !== row.parentId || prior.scopeId !== row.scopeId))
          throw new KnowledgeConflictError('page placement');
        edges[row.id] = { parentId: row.parentId, scopeId: row.scopeId };
      }
      if (runtime.hasRoutes()) {
        const home = page.isScope ? page : parents.at(-1)!;
        if (!runtime.requiresRoute(home.address!) || entries.has(home.id)) {
          // listPages omits scope rows; retain discoverable roots for breadcrumbs.
          ids.add(home.id);
        } else if (!reached(run, entries, page)) {
          direct.push(page.id);
          continue;
        }
      }
      ids.add(page.id);
    }
    cursor = batch.nextCursor;
  } while (cursor);
  await verifyRoutes(run);
  read.visiblePageIds = [...ids];
  read.projectionEdges = edges;
  if (runtime.hasRoutes()) {
    const { declarations, concrete } = runtime.compiled;
    const rules = [...declarations, ...concrete] as const;
    read.scopeDiscovery = {
      routed: rules.filter(([, entry]) => entry.declaration.discovery === 'routes').map(([key]) => key),
      legacy: [...concrete].filter(([, entry]) => entry.declaration.discovery === 'legacy').map(([key]) => key),
      published: [...entries.keys()],
      publications: run.publications,
      dependencies: [...run.routeDependencies.keys()].filter(id => edges[id]),
      direct,
    };
  }
}

/** Capture the exact edges checked here; moving a parent need not bump its children's versions. */
export async function placementGuard(
  storage: KnowledgeStorage,
  runtime: KnowledgeScopeRuntime,
  source: KnowledgePage,
  options: {
    run?: KnowledgeRun;
    destination?: KnowledgePage;
    merge?: boolean;
    allowVisibilityChange?: boolean;
    tree?: KnowledgePage[];
  } = {},
) {
  const { run, destination, merge, allowVisibilityChange } = options;
  const chain = async (page: KnowledgePage) => {
    if (page.isScope) return [];
    const parents =
      run?.authorizedParents.get(page) ??
      (page.parentId ? await storage.getPageParents({ parentId: page.parentId, read: 'all' }) : []);
    const home = parents.at(-1);
    if (
      !home?.isScope ||
      home.id !== page.scopeId ||
      parents.some(
        (row, i) => row.deletedAt || row.id !== (i ? parents[i - 1] : page)?.parentId || row.scopeId !== page.scopeId,
      )
    )
      throw new KnowledgeConflictError(page.id);
    return parents;
  };
  const before = await chain(source);
  const after = destination ? [destination, ...(await chain(destination))] : [];
  const home = before.at(-1)!;
  const target = after.at(-1);
  const tree = options.tree ?? (destination ? await knowledgeSubtree(storage, source) : [source]);
  const routed = runtime.requiresRoute(home.address!) || !!(target && runtime.requiresRoute(target.address!));
  const checked = new Map<string, KnowledgePage>();
  for (const row of [...before, ...after, ...tree]) {
    const previous = checked.get(row.id);
    if (
      previous &&
      (previous.version !== row.version || previous.parentId !== row.parentId || previous.scopeId !== row.scopeId)
    )
      throw new KnowledgeConflictError(row.id);
    checked.set(row.id, row);
  }
  const rows = [...checked.values()];
  const enforced = await runtime.enforcesPageVisibility(storage);
  const protectedTree = enforced && (routed || rows.some(row => row.type || row.requireStrictPages));
  if (destination && !allowVisibilityChange) {
    const losesCeiling = enforced && before.some(row => row.type && !after.some(next => next.id === row.id));
    const changesRoute = routed && (merge || source.parentId !== destination.id);
    if (losesCeiling || changesRoute || (protectedTree && home.id !== target?.id))
      throw new Error('Changing visibility requires an explicitly authorized host move.');
  }
  if (run) {
    const role = merge || !destination || target?.id !== home.id ? 'owner' : 'editor';
    for (const row of tree) {
      if (row.scopeId !== home.id || row.isScope) throw new Error('Cannot carry an independent scope.');
      await run.requirePageRole(home, row, role);
      if (target && target.id !== home.id) await run.requirePageRole(target, row, role);
    }
    if (target && destination)
      await run.requirePageRole(target, destination, home.id === target.id ? 'editor' : 'owner');
  }
  // The chunked delete contract cannot keep one authorization snapshot across commits.
  if (!destination && options.tree && protectedTree)
    throw new KnowledgeUnsupportedCapabilityError('atomic protected subtree deletion');
  if (!storage.getCapabilities().pagePlacementGuard) {
    if (protectedTree || (enforced && run && options.tree))
      throw new KnowledgeUnsupportedCapabilityError('atomic page placement');
    return;
  }
  return {
    rows: rows.map(({ id, version, scopeId, parentId }) => ({ id, version, scopeId, parentId })),
    descendants: tree.length - 1,
  };
}
