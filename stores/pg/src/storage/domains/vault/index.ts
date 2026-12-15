import { TABLE_SCHEMAS, TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS, VaultStorage } from '@mastra/core/storage';
import type { StorageVaultGrant, StorageVaultOwnerKey } from '@mastra/core/storage';
import type { VaultSession } from '@mastra/core/vault/ee';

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
    user: row.user ?? undefined,
    agent: row.agent ?? undefined,
    active: row.active,
    inactiveReason: row.inactiveReason ?? undefined,
    metadata: row.metadata ?? undefined,
  };
}

function rowToGrant(row: Record<string, any>): StorageVaultGrant {
  return {
    id: row.id,
    orgId: row.orgId,
    ownerKind: row.ownerKind,
    ownerId: row.ownerId,
    label: row.label,
    hosts: row.hosts,
    credential: row.credential,
    secretCiphertext: row.secretCiphertext ?? undefined,
    createdAt: new Date(row.createdAt),
    revokedAt: row.revokedAt ? new Date(row.revokedAt) : undefined,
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

  async getSession(sessionId: string) {
    const row = await this.#client.oneOrNone(`SELECT * FROM ${this.#sessions} WHERE "sessionId" = $1`, [sessionId]);
    return row ? rowToSession(row) : null;
  }

  async saveSession(s: VaultSession) {
    await this.#client.none(
      `INSERT INTO ${this.#sessions} ("sessionId","orgId","user","agent","active","inactiveReason","metadata","updatedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,now())
       ON CONFLICT ("sessionId") DO UPDATE SET "orgId"=EXCLUDED."orgId", "user"=EXCLUDED."user",
         "agent"=EXCLUDED."agent", "active"=EXCLUDED."active", "inactiveReason"=EXCLUDED."inactiveReason", "metadata"=EXCLUDED."metadata", "updatedAt"=now()`,
      [
        s.sessionId,
        s.orgId,
        s.user ? JSON.stringify(s.user) : null,
        s.agent ? JSON.stringify(s.agent) : null,
        s.active,
        s.inactiveReason ?? null,
        s.metadata ? JSON.stringify(s.metadata) : null,
      ],
    );
  }

  async insertGrant(g: StorageVaultGrant) {
    await this.#client.none(
      `INSERT INTO ${this.#grants} ("id","orgId","ownerKind","ownerId","label","hosts","credential","secretCiphertext","createdAt","revokedAt")
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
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
      ],
    );
  }

  async listActiveGrants({ orgId, ownerKind, ownerId }: StorageVaultOwnerKey) {
    const rows = await this.#client.manyOrNone(
      `SELECT * FROM ${this.#grants} WHERE "orgId" = $1 AND "ownerKind" = $2 AND "ownerId" = $3 AND "revokedAt" IS NULL ORDER BY "createdAt"`,
      [orgId, ownerKind, ownerId],
    );
    return rows.map(rowToGrant);
  }

  async listActiveGrantsForOwners({ orgId, owners }: { orgId: string; owners: { kind: string; id: string }[] }) {
    if (owners.length === 0) return [];
    const clause = owners.map((_, i) => `("ownerKind" = $${i * 2 + 2} AND "ownerId" = $${i * 2 + 3})`).join(' OR ');
    const rows = await this.#client.manyOrNone(
      `SELECT * FROM ${this.#grants} WHERE "orgId" = $1 AND "revokedAt" IS NULL AND (${clause}) ORDER BY "createdAt"`,
      [orgId, ...owners.flatMap(o => [o.kind, o.id])],
    );
    return rows.map(rowToGrant);
  }

  async revokeGrant({
    id,
    orgId,
    ownerKind,
    ownerId,
    revokedAt,
  }: StorageVaultOwnerKey & { id: string; revokedAt: Date }) {
    const rows = await this.#client.manyOrNone(
      `UPDATE ${this.#grants} SET "revokedAt" = $1 WHERE "id" = $2 AND "orgId" = $3 AND "ownerKind" = $4 AND "ownerId" = $5 AND "revokedAt" IS NULL RETURNING "id"`,
      [revokedAt, id, orgId, ownerKind, ownerId],
    );
    return rows.length > 0;
  }
}
