import type { FactoryStorage } from '@mastra/core/storage';
import { FACTORY_PROJECTS_SCHEMA } from '../storage/domains/projects/base.js';
import type { LibSQLExecutable, PgQueryable } from './catalog.js';

export interface ProjectScope {
  orgId: string;
  factoryProjectId: string;
}

/**
 * Every project in the store, across all orgs, read from storage rather than from whatever boards
 * a server has loaded, so a project nobody has opened since the upgrade still counts. A store
 * that never created the projects table has none. The table belongs to the app, so this reads it
 * with a plain query and never registers it: registering runs DDL that could alter a table a newer
 * or older release declared differently.
 */
export async function listProjectScopes(storage: FactoryStorage): Promise<ProjectScope[]> {
  if (!storage.collectionExists) {
    throw new Error('This storage backend cannot report which tables exist, so its projects cannot be listed safely.');
  }
  if (!(await storage.collectionExists(FACTORY_PROJECTS_SCHEMA.name))) return [];
  const database = storage.authDatabase?.();
  let rows: Record<string, unknown>[];
  if (database?.dialect === 'postgres') {
    ({ rows } = await (database.pool as PgQueryable).query(
      `SELECT org_id, id::text AS id FROM "${FACTORY_PROJECTS_SCHEMA.name}" ORDER BY org_id, id`,
    ));
  } else if (database?.dialect === 'libsql') {
    ({ rows } = await (database.client as LibSQLExecutable).execute(
      `SELECT org_id, id FROM "${FACTORY_PROJECTS_SCHEMA.name}" ORDER BY org_id, id`,
    ));
  } else {
    throw new Error('This storage backend cannot read its projects table without registering it.');
  }
  return rows.map(row => ({ orgId: String(row.org_id), factoryProjectId: String(row.id) }));
}
