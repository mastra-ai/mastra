import { VaultStorage } from '@mastra/core/storage';
import type { StorageVaultGrant, StorageVaultOwnerKey } from '@mastra/core/storage';
import type { VaultSession } from '@mastra/core/vault/ee';

import { resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import type { SqliteClient as Client } from '../../db/client';

const TABLE_VAULT_GRANTS = 'mastra_vault_grants';
const TABLE_VAULT_SESSIONS = 'mastra_vault_sessions';

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
const parse = <T>(v: unknown): T | undefined => (v == null ? undefined : (JSON.parse(String(v)) as T));

function rowToSession(row: Record<string, unknown>): VaultSession {
  return {
    sessionId: String(row.sessionId),
    orgId: String(row.orgId),
    user: parse(row.user),
    agent: parse(row.agent),
    active: Number(row.active) === 1,
    inactiveReason: row.inactiveReason == null ? undefined : String(row.inactiveReason),
    metadata: parse(row.metadata),
  };
}

function rowToGrant(row: Record<string, unknown>): StorageVaultGrant {
  return {
    id: String(row.id),
    orgId: String(row.orgId),
    ownerKind: String(row.ownerKind),
    ownerId: String(row.ownerId),
    label: String(row.label),
    hosts: parse<string[]>(row.hosts) ?? [],
    credential: parse(row.credential)!,
    secretCiphertext: row.secretCiphertext == null ? undefined : String(row.secretCiphertext),
    createdAt: new Date(String(row.createdAt)),
    revokedAt: row.revokedAt == null ? undefined : new Date(String(row.revokedAt)),
  };
}

export class VaultLibSQL extends VaultStorage {
  #client: Client;

  constructor(config: LibSQLDomainConfig) {
    super();
    this.#client = resolveClient(config);
  }

  async getBinding({ id }: { id: string }) {
    const row = (await this.#client.execute({ sql: `SELECT value FROM mastra_vault_bindings WHERE id=?`, args: [id] }))
      .rows[0];
    return row ? String(row.value) : null;
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    const { id, expected, value } = input;
    return (
      (
        await this.#client.execute(
          expected === null
            ? {
                sql: `INSERT INTO mastra_vault_bindings (id,value) VALUES (?,?) ON CONFLICT DO NOTHING`,
                args: [id, value],
              }
            : { sql: `UPDATE mastra_vault_bindings SET value=? WHERE id=? AND value=?`, args: [value, id, expected] },
        )
      ).rowsAffected === 1
    );
  }
  async init(): Promise<void> {
    await this.#client.execute(
      `CREATE TABLE IF NOT EXISTS mastra_vault_bindings (id TEXT PRIMARY KEY, value TEXT NOT NULL)`,
    );

    await this.#client.execute(`CREATE TABLE IF NOT EXISTS "${TABLE_VAULT_SESSIONS}" (
      "sessionId" TEXT PRIMARY KEY, "orgId" TEXT NOT NULL, "user" TEXT, "agent" TEXT,
      "active" INTEGER NOT NULL, "inactiveReason" TEXT, "metadata" TEXT, "updatedAt" TEXT NOT NULL)`);
    await this.#client.execute(`CREATE TABLE IF NOT EXISTS "${TABLE_VAULT_GRANTS}" (
      "id" TEXT PRIMARY KEY, "orgId" TEXT NOT NULL, "ownerKind" TEXT NOT NULL, "ownerId" TEXT NOT NULL,
      "label" TEXT NOT NULL, "hosts" TEXT NOT NULL, "credential" TEXT NOT NULL, "secretCiphertext" TEXT,
      "createdAt" TEXT NOT NULL, "revokedAt" TEXT)`);
    await this.#client.execute(
      `CREATE INDEX IF NOT EXISTS idx_vault_grants_owner ON "${TABLE_VAULT_GRANTS}" ("orgId", "ownerKind", "ownerId")`,
    );
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#client.execute(`DELETE FROM mastra_vault_bindings`);

    await this.#client.execute(`DELETE FROM "${TABLE_VAULT_SESSIONS}"`);
    await this.#client.execute(`DELETE FROM "${TABLE_VAULT_GRANTS}"`);
  }

  async getSession(sessionId: string) {
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_SESSIONS}" WHERE "sessionId" = ? LIMIT 1`,
      args: [sessionId],
    });
    const row = result.rows?.[0];
    return row ? rowToSession(row as unknown as Record<string, unknown>) : null;
  }

  async saveSession(s: VaultSession) {
    await this.#client.execute({
      sql: `INSERT INTO "${TABLE_VAULT_SESSIONS}" ("sessionId","orgId","user","agent","active","inactiveReason","metadata","updatedAt")
            VALUES (?,?,?,?,?,?,?,?)
            ON CONFLICT("sessionId") DO UPDATE SET "orgId"=excluded."orgId", "user"=excluded."user",
              "agent"=excluded."agent", "active"=excluded."active", "inactiveReason"=excluded."inactiveReason", "metadata"=excluded."metadata",
              "updatedAt"=excluded."updatedAt"`,
      args: [
        s.sessionId,
        s.orgId,
        json(s.user),
        json(s.agent),
        s.active ? 1 : 0,
        s.inactiveReason ?? null,
        json(s.metadata),
        new Date().toISOString(),
      ],
    });
  }

  async insertGrant(g: StorageVaultGrant) {
    await this.#client.execute({
      sql: `INSERT INTO "${TABLE_VAULT_GRANTS}" ("id","orgId","ownerKind","ownerId","label","hosts","credential","secretCiphertext","createdAt","revokedAt")
            VALUES (?,?,?,?,?,?,?,?,?,?)`,
      args: [
        g.id,
        g.orgId,
        g.ownerKind,
        g.ownerId,
        g.label,
        json(g.hosts),
        json(g.credential),
        g.secretCiphertext ?? null,
        g.createdAt.toISOString(),
        g.revokedAt?.toISOString() ?? null,
      ],
    });
  }

  async listActiveGrants({ orgId, ownerKind, ownerId }: StorageVaultOwnerKey) {
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_GRANTS}" WHERE "orgId" = ? AND "ownerKind" = ? AND "ownerId" = ? AND "revokedAt" IS NULL ORDER BY "createdAt"`,
      args: [orgId, ownerKind, ownerId],
    });
    return (result.rows ?? []).map(r => rowToGrant(r as unknown as Record<string, unknown>));
  }

  async listActiveGrantsForOwners({ orgId, owners }: { orgId: string; owners: { kind: string; id: string }[] }) {
    if (owners.length === 0) return [];
    const ownerClause = owners.map(() => '("ownerKind" = ? AND "ownerId" = ?)').join(' OR ');
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_GRANTS}" WHERE "orgId" = ? AND "revokedAt" IS NULL AND (${ownerClause}) ORDER BY "createdAt"`,
      args: [orgId, ...owners.flatMap(o => [o.kind, o.id])],
    });
    return (result.rows ?? []).map(r => rowToGrant(r as unknown as Record<string, unknown>));
  }

  async revokeGrant({
    id,
    orgId,
    ownerKind,
    ownerId,
    revokedAt,
  }: StorageVaultOwnerKey & { id: string; revokedAt: Date }) {
    const result = await this.#client.execute({
      sql: `UPDATE "${TABLE_VAULT_GRANTS}" SET "revokedAt" = ? WHERE "id" = ? AND "orgId" = ? AND "ownerKind" = ? AND "ownerId" = ? AND "revokedAt" IS NULL`,
      args: [revokedAt.toISOString(), id, orgId, ownerKind, ownerId],
    });
    return result.rowsAffected > 0;
  }
}
