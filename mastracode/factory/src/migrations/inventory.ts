import type { FactoryStorage } from '@mastra/core/storage';
import { FACTORY_PROJECTS_SCHEMA } from '../storage/domains/projects/base.js';

export interface ProjectScope {
  orgId: string;
  factoryProjectId: string;
}

const PAGE_SIZE = 500;

/**
 * Every project in the store, across all orgs, read from storage rather than from whatever boards
 * a server has loaded, so a project nobody has opened since the upgrade still counts. A store
 * that never created the projects table has none.
 */
export async function listProjectScopes(storage: FactoryStorage): Promise<ProjectScope[]> {
  if (!storage.collectionExists) {
    throw new Error('This storage backend cannot report which tables exist, so its projects cannot be listed safely.');
  }
  if (!(await storage.collectionExists(FACTORY_PROJECTS_SCHEMA.name))) return [];
  await storage.ensureCollections([FACTORY_PROJECTS_SCHEMA]);
  const scopes: ProjectScope[] = [];
  let cursor: { values: string[] } | undefined;
  for (;;) {
    const rows = await storage.ops.findMany<{ id: string; org_id: string }>(
      FACTORY_PROJECTS_SCHEMA.name,
      {},
      {
        orderBy: [
          ['org_id', 'asc'],
          ['id', 'asc'],
        ],
        limit: PAGE_SIZE,
        ...(cursor ? { cursor } : {}),
      },
    );
    for (const row of rows) scopes.push({ orgId: row.org_id, factoryProjectId: String(row.id) });
    if (rows.length < PAGE_SIZE) return scopes;
    const last = rows[rows.length - 1]!;
    cursor = { values: [last.org_id, String(last.id)] };
  }
}
