import { TABLE_SCHEMAS, TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS, VaultStorage } from '@mastra/core/storage';
import type { StorageVaultGrant, StorageVaultOwnerKey } from '@mastra/core/storage';
import type { VaultScope, VaultSubject, VaultSession } from '@mastra/core/vault/ee';

import { schemaNamePrefix } from '../../../shared/schema-name';
import type { DbClient } from '../../client';
import { PgDB, generateIndexSQL, generateTableSQL, resolvePgConfig } from '../../db';
import type { PgDomainConfig } from '../../db';
import { normalizeDefaultIndexNames } from '../../db/constraint-utils';
import { isDuplicateRelationError } from '../../db/pg-errors';
import { getSchemaSnapshot } from '../../db/schema-snapshot';
import { getSchemaName, getTableName } from '../utils';

const ownerIndex = (schemaPrefix: string) =>
  normalizeDefaultIndexNames([
    {
      name: `${schemaPrefix}idx_vault_grants_owner`,
      table: TABLE_VAULT_GRANTS,
      columns: ['orgId', 'ownerKind', 'ownerId'],
    },
  ])[0]!;

function rowToSession(row: Record<string, any>): VaultSession {
  return {
    sessionId: row.sessionId,
    orgId: row.orgId,
    projectId: row.projectId ?? undefined,
    environmentId: row.environmentId ?? undefined,
    principal: row.principal,
    target: row.target,
    bindingId: row.bindingId ?? undefined,
    active: row.active,
    inactiveReason: row.inactiveReason ?? undefined,
    metadata: row.metadata ?? undefined,
  };
}

function rowToGrant(row: Record<string, any>): StorageVaultGrant {
  return {
    id: row.id,
    orgId: row.orgId,
    projectId: row.projectId ?? undefined,
    environmentId: row.environmentId ?? undefined,
    ownerKind: row.ownerKind,
    ownerId: row.ownerId,
    label: row.label,
    hosts: row.hosts,
    credential: row.credential,
    secretCiphertext: row.secretCiphertext ?? undefined,
    createdAt: new Date(row.createdAtZ ?? row.createdAt),
    revokedAt: (row.revokedAtZ ?? row.revokedAt) ? new Date(row.revokedAtZ ?? row.revokedAt) : undefined,
  };
}

export class VaultPG extends VaultStorage {
  #client: DbClient;
  #db: PgDB;
  #schemaPrefix: string;
  #skipDefaultIndexes?: boolean;
  #schemaName?: string;
  #bindings: string;
  #sessions: string;
  #grants: string;

  constructor(config: PgDomainConfig) {
    super();
    const { client, readClient, schemaName, skipDefaultIndexes } = resolvePgConfig(config);
    this.#schemaName = schemaName;
    this.#client = client;
    this.#db = new PgDB({ client, readClient, schemaName, skipDefaultIndexes });
    this.#skipDefaultIndexes = skipDefaultIndexes;
    const parsed = schemaName ? schemaNamePrefix(schemaName) : '';
    this.#schemaPrefix = parsed && parsed !== 'public' ? `${parsed}_` : '';
    const schema = getSchemaName(schemaName);
    this.#bindings = getTableName({ indexName: 'mastra_vault_bindings', schemaName: schema });
    this.#sessions = getTableName({ indexName: TABLE_VAULT_SESSIONS, schemaName: schema });
    this.#grants = getTableName({ indexName: TABLE_VAULT_GRANTS, schemaName: schema });
  }

  static getExportDDL(schemaName?: string): string[] {
    const parsed = schemaName ? schemaNamePrefix(schemaName) : '';
    const schemaPrefix = parsed && parsed !== 'public' ? `${parsed}_` : '';
    return [
      `CREATE TABLE IF NOT EXISTS ${getTableName({ indexName: 'mastra_vault_bindings', schemaName: getSchemaName(schemaName) })} (id TEXT PRIMARY KEY, value TEXT NOT NULL);`,
      generateTableSQL({
        tableName: TABLE_VAULT_SESSIONS,
        schema: TABLE_SCHEMAS[TABLE_VAULT_SESSIONS],
        schemaName,
        includeAllConstraints: true,
      }),
      generateTableSQL({
        tableName: TABLE_VAULT_GRANTS,
        schema: TABLE_SCHEMAS[TABLE_VAULT_GRANTS],
        schemaName,
        includeAllConstraints: true,
      }),
      generateIndexSQL(ownerIndex(schemaPrefix), schemaName),
    ];
  }

  async getBinding({ id }: { id: string }) {
    const row = await this.#client.oneOrNone(`SELECT value FROM ${this.#bindings} WHERE id=$1`, [id]);
    return row ? String(row.value) : null;
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    const { id, expected, value } = input;
    return !!(await this.#client.oneOrNone(
      expected === null
        ? `INSERT INTO ${this.#bindings} (id,value) VALUES ($1,$2) ON CONFLICT DO NOTHING RETURNING id`
        : `UPDATE ${this.#bindings} SET value=$2 WHERE id=$1 AND value=$3 RETURNING id`,
      expected === null ? [id, value] : [id, value, expected],
    ));
  }
  async init(): Promise<void> {
    await this.#db.createTable({ tableName: TABLE_VAULT_SESSIONS, schema: TABLE_SCHEMAS[TABLE_VAULT_SESSIONS] });
    if (!getSchemaSnapshot(this.#client, this.#schemaName)?.tables.has('mastra_vault_bindings')) {
      try {
        await this.#client.none(
          `CREATE TABLE IF NOT EXISTS ${this.#bindings} (id TEXT PRIMARY KEY, value TEXT NOT NULL)`,
        );
      } catch (error) {
        if (!isDuplicateRelationError(error)) throw error;
        await this.#client.none(`SELECT id, value FROM ${this.#bindings} LIMIT 0`);
      }
    }
    await this.#db.createTable({ tableName: TABLE_VAULT_GRANTS, schema: TABLE_SCHEMAS[TABLE_VAULT_GRANTS] });
    if (!this.#skipDefaultIndexes) await this.#db.createIndex(ownerIndex(this.#schemaPrefix));
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#client.none(`DELETE FROM ${this.#bindings}`);

    await this.#client.none(`DELETE FROM ${this.#sessions}`);
    await this.#client.none(`DELETE FROM ${this.#grants}`);
  }

  async getSession({ sessionId }: { sessionId: string }) {
    const row = await this.#client.oneOrNone(`SELECT * FROM ${this.#sessions} WHERE "sessionId" = $1`, [sessionId]);
    return row ? rowToSession(row) : null;
  }

  async saveSession(s: VaultSession) {
    await this.#client.none(
      `INSERT INTO ${this.#sessions} ("sessionId","orgId","principal","target","active","inactiveReason","metadata","projectId","environmentId","bindingId","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,now())
       ON CONFLICT ("sessionId") DO UPDATE SET "projectId"=excluded."projectId","environmentId"=excluded."environmentId","bindingId"=excluded."bindingId","orgId"=EXCLUDED."orgId", "principal"=EXCLUDED."principal",
         "target"=EXCLUDED."target", "active"=EXCLUDED."active", "inactiveReason"=EXCLUDED."inactiveReason", "metadata"=EXCLUDED."metadata", "updatedAt"=now()`,
      [
        s.sessionId,
        s.orgId,
        s.principal ? JSON.stringify(s.principal) : null,
        s.target ? JSON.stringify(s.target) : null,
        s.active,
        s.inactiveReason ?? null,
        s.metadata ? JSON.stringify(s.metadata) : null,
        s.projectId ?? null,
        s.environmentId ?? null,
        s.bindingId ?? null,
      ],
    );
  }

  async insertGrant(g: StorageVaultGrant) {
    await this.#client.none(
      `INSERT INTO ${this.#grants} ("id","orgId","ownerKind","ownerId","label","hosts","credential","secretCiphertext","createdAt","revokedAt","projectId","environmentId","createdAtZ","revokedAtZ")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14)`,
      [
        g.id,
        g.orgId,
        g.ownerKind,
        g.ownerId,
        g.label,
        JSON.stringify(g.hosts),
        JSON.stringify(g.credential),
        g.secretCiphertext ?? null,
        g.createdAt,
        g.revokedAt ?? null,
        g.projectId ?? null,
        g.environmentId ?? null,
        g.createdAt.toISOString(),
        g.revokedAt?.toISOString() ?? null,
      ],
    );
  }

  async listActiveGrants({ orgId, projectId, environmentId, ownerKind, ownerId }: StorageVaultOwnerKey) {
    const rows = await this.#client.manyOrNone(
      `SELECT * FROM ${this.#grants} WHERE "orgId" = $1 AND "ownerKind" = $2 AND "ownerId" = $3 AND "projectId" IS NOT DISTINCT FROM $4 AND "environmentId" IS NOT DISTINCT FROM $5 AND ("revokedAt" IS NULL) ORDER BY "createdAtZ"`,
      [orgId, ownerKind, ownerId, projectId ?? null, environmentId ?? null],
    );
    return rows.map(rowToGrant);
  }

  async listActiveGrantsForOwners({
    orgId,
    projectId,
    environmentId,
    owners,
  }: VaultScope & { owners: readonly VaultSubject[] }) {
    if (owners.length === 0) return [];
    const clause = owners.map((_, i) => `("ownerKind" = $${i * 2 + 4} AND "ownerId" = $${i * 2 + 5})`).join(' OR ');
    const rows = await this.#client.manyOrNone(
      `SELECT * FROM ${this.#grants} WHERE "orgId" = $1 AND "projectId" IS NOT DISTINCT FROM $2 AND "environmentId" IS NOT DISTINCT FROM $3 AND ("revokedAt" IS NULL) AND (${clause}) ORDER BY "createdAtZ"`,
      [orgId, projectId ?? null, environmentId ?? null, ...owners.flatMap(o => [o.kind, o.id])],
    );
    const priority = (grant: StorageVaultGrant) =>
      owners.findIndex(o => o.kind === grant.ownerKind && o.id === grant.ownerId);
    return rows.map(rowToGrant).sort((a, b) => priority(a) - priority(b));
  }

  async revokeGrant({
    id,
    orgId,
    projectId,
    environmentId,
    ownerKind,
    ownerId,
    revokedAt,
  }: StorageVaultOwnerKey & { id: string; revokedAt: Date }) {
    const rows = await this.#client.manyOrNone(
      `UPDATE ${this.#grants} SET "revokedAt" = $1, "revokedAtZ" = $8 WHERE "id" = $2 AND "orgId" = $3 AND "ownerKind" = $4 AND "ownerId" = $5 AND "projectId" IS NOT DISTINCT FROM $6 AND "environmentId" IS NOT DISTINCT FROM $7 AND ("revokedAt" IS NULL) RETURNING "id"`,
      [revokedAt, id, orgId, ownerKind, ownerId, projectId ?? null, environmentId ?? null, revokedAt.toISOString()],
    );
    return rows.length > 0;
  }
}
