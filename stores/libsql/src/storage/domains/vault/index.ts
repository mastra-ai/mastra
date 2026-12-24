import { TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS, VaultStorage } from '@mastra/core/storage';
import type { StorageVaultGrant, StorageVaultOwnerKey } from '@mastra/core/storage';
import type { VaultAuthority, VaultSessionWrite, VaultScope, VaultSubject, VaultSession } from '@mastra/core/vault/ee';

import { resolveClient } from '../../db';
import type { LibSQLDomainConfig } from '../../db';
import { isRemoteClient } from '../../db/client';
import type { SqliteClient as Client } from '../../db/client';

const json = (v: unknown) => (v === undefined ? null : JSON.stringify(v));
const parse = <T>(v: unknown): T | undefined => (v == null ? undefined : (JSON.parse(String(v)) as T));

function rowToSession(row: Record<string, unknown>): VaultSession {
  return {
    sessionId: String(row.sessionId),
    keyId: String(row.keyId),
    mac: String(row.mac),
    orgId: String(row.orgId),
    projectId: row.projectId == null ? undefined : String(row.projectId),
    environmentId: row.environmentId == null ? undefined : String(row.environmentId),
    principal: parse<VaultSession['principal']>(row.principal)!,
    target: parse<VaultSession['target']>(row.target)!,
    bindingId: row.bindingId == null ? undefined : String(row.bindingId),
    expiresAt: new Date(String(row.expiresAt)),
    active: Number(row.active) === 1,
    inactiveReason: row.inactiveReason == null ? undefined : String(row.inactiveReason),
    metadata: parse(row.metadata),
  };
}

function parseOwnerKind(kind: unknown): VaultSubject['kind'] {
  if (
    kind === 'user' ||
    kind === 'agent' ||
    kind === 'workload' ||
    kind === 'environment' ||
    kind === 'sandbox' ||
    kind === 'server'
  )
    return kind;
  throw new Error('Invalid Vault owner kind');
}
function rowToGrant(row: Record<string, unknown>): StorageVaultGrant {
  return {
    id: String(row.id),
    keyId: String(row.keyId),
    mac: String(row.mac),
    orgId: String(row.orgId),
    projectId: row.projectId == null ? undefined : String(row.projectId),
    environmentId: row.environmentId == null ? undefined : String(row.environmentId),
    ownerKind: parseOwnerKind(row.ownerKind),
    ownerId: String(row.ownerId),
    label: String(row.label),
    hosts: parse<string[]>(row.hosts) ?? [],
    credential: parse(row.credential)!,
    delegateAgentId: row.delegateAgentId == null ? undefined : String(row.delegateAgentId),
    approvedAgentIds: parse<string[]>(row.approvedAgentIds),
    expiresAt: row.expiresAt == null ? undefined : new Date(String(row.expiresAt)),
    secretCiphertext: row.secretCiphertext == null ? undefined : String(row.secretCiphertext),
    createdAt: new Date(String(row.createdAt)),
    revokedAt: row.revokedAt == null ? undefined : new Date(String(row.revokedAt)),
  };
}

export class VaultLibSQL extends VaultStorage {
  #client: Client;

  constructor(config: LibSQLDomainConfig) {
    super();
    if (
      config.embeddedReplica ||
      ('client' in config && config.embeddedReplica !== false && !isRemoteClient(config.client))
    ) {
      throw new Error('Vault requires a primary client or a standalone database URL.');
    }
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
      "sessionId" TEXT PRIMARY KEY, "keyId" TEXT NOT NULL, "mac" TEXT NOT NULL, "orgId" TEXT NOT NULL,"projectId" TEXT,"environmentId" TEXT, "principal" TEXT NOT NULL, "target" TEXT NOT NULL,"bindingId" TEXT,
      "expiresAt" TEXT NOT NULL, "active" INTEGER NOT NULL, "inactiveReason" TEXT, "metadata" TEXT, "updatedAt" TEXT NOT NULL)`);
    await this.#client.execute(`CREATE TABLE IF NOT EXISTS "${TABLE_VAULT_GRANTS}" (
      "id" TEXT PRIMARY KEY, "keyId" TEXT NOT NULL, "mac" TEXT NOT NULL, "orgId" TEXT NOT NULL,"projectId" TEXT,"environmentId" TEXT, "ownerKind" TEXT NOT NULL, "ownerId" TEXT NOT NULL,
      "label" TEXT NOT NULL, "hosts" TEXT NOT NULL, "credential" TEXT NOT NULL, "secretCiphertext" TEXT,
      "createdAt" TEXT NOT NULL, "revokedAt" TEXT, "delegateAgentId" TEXT, "approvedAgentIds" TEXT, "expiresAt" TEXT)`);
    for (const column of ['approvedAgentIds', 'expiresAt']) await this.#addGrantColumn(column);
    await this.#client.execute(
      `CREATE INDEX IF NOT EXISTS idx_vault_grants_owner ON "${TABLE_VAULT_GRANTS}" ("orgId", "ownerKind", "ownerId")`,
    );
  }

  async #addGrantColumn(column: string) {
    const exists = async () =>
      (await this.#client.execute(`PRAGMA table_info("${TABLE_VAULT_GRANTS}")`)).rows.some(r => r.name === column);
    if (await exists()) return;
    try {
      await this.#client.execute(`ALTER TABLE "${TABLE_VAULT_GRANTS}" ADD COLUMN "${column}" TEXT`);
    } catch (error) {
      // Another server may have added it first.
      if (!(await exists())) throw error;
    }
  }

  async dangerouslyClearAll(): Promise<void> {
    await this.#client.execute(`DELETE FROM mastra_vault_bindings`);

    await this.#client.execute(`DELETE FROM "${TABLE_VAULT_SESSIONS}"`);
    await this.#client.execute(`DELETE FROM "${TABLE_VAULT_GRANTS}"`);
  }

  async getSession({ sessionId }: { sessionId: string }) {
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_SESSIONS}" WHERE "sessionId" = ? LIMIT 1`,
      args: [sessionId],
    });
    const row = result.rows?.[0];
    return row ? rowToSession(row as unknown as Record<string, unknown>) : null;
  }

  async compareAndSetSession({ session: s, expectedMac }: VaultSessionWrite) {
    if (!Number.isFinite(s.expiresAt.getTime())) return false;
    const values = [
      s.orgId,
      json(s.principal),
      json(s.target),
      s.active ? 1 : 0,
      s.inactiveReason ?? null,
      json(s.metadata),
      s.projectId ?? null,
      s.environmentId ?? null,
      s.bindingId ?? null,
      new Date().toISOString(),
      s.expiresAt.toISOString(),
      s.keyId,
      s.mac,
      s.sessionId,
    ];
    const result = await this.#client.execute(
      expectedMac === null
        ? {
            sql: `INSERT INTO "${TABLE_VAULT_SESSIONS}" (orgId,principal,target,active,inactiveReason,metadata,projectId,environmentId,bindingId,updatedAt,expiresAt,keyId,mac,sessionId) SELECT ?,?,?,?,?,?,?,?,?,?,?,?,?,?
              WHERE ? = 0 OR julianday(?) > julianday('now')
              ON CONFLICT(sessionId) DO NOTHING`,
            args: [...values, s.active ? 1 : 0, s.expiresAt.toISOString()],
          }
        : {
            sql: `UPDATE "${TABLE_VAULT_SESSIONS}" SET orgId=?,principal=?,target=?,active=?,inactiveReason=?,metadata=?,projectId=?,environmentId=?,bindingId=?,updatedAt=?,expiresAt=?,keyId=?,mac=? WHERE sessionId=? AND mac=? AND active=1
              AND (? = 0 OR (julianday(expiresAt) > julianday('now') AND julianday(?) > julianday('now')))`,
            args: [...values, expectedMac, s.active ? 1 : 0, s.expiresAt.toISOString()],
          },
    );
    return result.rowsAffected === 1;
  }

  async insertGrant(g: StorageVaultGrant) {
    await this.#client.execute({
      sql: `INSERT INTO "${TABLE_VAULT_GRANTS}" ("id","orgId","ownerKind","ownerId","label","hosts","credential","secretCiphertext","createdAt","revokedAt","projectId","environmentId","keyId","mac","delegateAgentId","approvedAgentIds","expiresAt")
            VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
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
        g.projectId ?? null,
        g.environmentId ?? null,
        g.keyId,
        g.mac,
        g.delegateAgentId ?? null,
        json(g.approvedAgentIds),
        g.expiresAt?.toISOString() ?? null,
      ],
    });
  }

  async listActiveGrants({ orgId, projectId, environmentId, ownerKind, ownerId }: StorageVaultOwnerKey) {
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_GRANTS}" WHERE "orgId" = ? AND "ownerKind" = ? AND "ownerId" = ? AND "projectId" IS ? AND "environmentId" IS ? AND ("revokedAt" IS NULL) ORDER BY "createdAt"`,
      args: [orgId, ownerKind, ownerId, projectId ?? null, environmentId ?? null],
    });
    return (result.rows ?? []).map(r => rowToGrant(r as unknown as Record<string, unknown>));
  }

  async listActiveGrantsForOwners({
    orgId,
    projectId,
    environmentId,
    owners,
  }: VaultScope & { owners: readonly VaultSubject[] }) {
    if (owners.length === 0) return [];
    const ownerClause = owners.map(() => '("ownerKind" = ? AND "ownerId" = ?)').join(' OR ');
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_GRANTS}" WHERE "orgId" = ? AND "projectId" IS ? AND "environmentId" IS ? AND ("revokedAt" IS NULL) AND (${ownerClause}) ORDER BY "createdAt"`,
      args: [orgId, projectId ?? null, environmentId ?? null, ...owners.flatMap(o => [o.kind, o.id])],
    });
    const priority = (grant: StorageVaultGrant) =>
      owners.findIndex(o => o.kind === grant.ownerKind && o.id === grant.ownerId);
    return (result.rows ?? [])
      .map(r => rowToGrant(r as unknown as Record<string, unknown>))
      .sort((a, b) => priority(a) - priority(b));
  }

  async listActiveLinkedGrants({ orgId, parentGrantId }: { orgId: string; parentGrantId: string }) {
    const result = await this.#client.execute({
      sql: `SELECT * FROM "${TABLE_VAULT_GRANTS}" WHERE "orgId" = ? AND ("revokedAt" IS NULL) AND json_extract("credential", '$.type') = 'parent' AND json_extract("credential", '$.grantId') = ? ORDER BY "createdAt"`,
      args: [orgId, parentGrantId],
    });
    return (result.rows ?? []).map(r => rowToGrant(r as unknown as Record<string, unknown>));
  }

  async revokeGrant({
    id,
    orgId,
    projectId,
    environmentId,
    ownerKind,
    ownerId,
    revokedAt,
    keyId,
    mac,
    expectedMac,
  }: StorageVaultOwnerKey & VaultAuthority & { expectedMac: string; id: string; revokedAt: Date }) {
    const result = await this.#client.execute({
      sql: `UPDATE "${TABLE_VAULT_GRANTS}" SET "revokedAt" = ?,keyId=?,mac=? WHERE mac=? AND "id" = ? AND "orgId" = ? AND "ownerKind" = ? AND "ownerId" = ? AND "projectId" IS ? AND "environmentId" IS ? AND ("revokedAt" IS NULL)`,
      args: [
        revokedAt.toISOString(),
        keyId,
        mac,
        expectedMac,
        id,
        orgId,
        ownerKind,
        ownerId,
        projectId ?? null,
        environmentId ?? null,
      ],
    });
    return result.rowsAffected > 0;
  }
}
