import { TABLE_VAULT_GRANTS, TABLE_VAULT_SESSIONS, VaultStorage } from '@mastra/core/storage';
import type { StorageVaultGrant, StorageVaultOwnerKey } from '@mastra/core/storage';
import type { VaultSession } from '@mastra/core/vault/ee';

import type { MongoDBConnector } from '../../connectors/MongoDBConnector';
import { resolveMongoDBConfig } from '../../db';
import type { MongoDBDomainConfig } from '../../types';

function docToSession(doc: Record<string, any>): VaultSession {
  return {
    sessionId: doc.sessionId,
    orgId: doc.orgId,
    user: doc.user ?? undefined,
    agent: doc.agent ?? undefined,
    active: doc.active,
    inactiveReason: doc.inactiveReason ?? undefined,
    metadata: doc.metadata ?? undefined,
  };
}

function docToGrant(doc: Record<string, any>): StorageVaultGrant {
  return {
    id: doc.id,
    orgId: doc.orgId,
    ownerKind: doc.ownerKind,
    ownerId: doc.ownerId,
    label: doc.label,
    hosts: doc.hosts,
    credential: doc.credential,
    secretCiphertext: doc.secretCiphertext ?? undefined,
    createdAt: new Date(doc.createdAt),
    revokedAt: doc.revokedAt ? new Date(doc.revokedAt) : undefined,
  };
}

export class VaultMongoDB extends VaultStorage {
  #connector: MongoDBConnector;

  constructor(config: MongoDBDomainConfig) {
    super();
    this.#connector = resolveMongoDBConfig(config);
  }

  #sessions() {
    return this.#connector.getCollection(TABLE_VAULT_SESSIONS);
  }

  #grants() {
    return this.#connector.getCollection(TABLE_VAULT_GRANTS);
  }

  #bindings() {
    return this.#connector.getCollection('mastra_vault_bindings');
  }
  async getBinding({ id }: { id: string }) {
    const row = await (await this.#bindings()).findOne({ id });
    return row ? String(row.value) : null;
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    const { id, expected, value } = input;
    const col = await this.#bindings();
    if (expected === null) {
      try {
        await col.insertOne({ id, value });
        return true;
      } catch (error) {
        if (error instanceof Error && 'code' in error && error.code === 11000) return false;
        throw error;
      }
    }
    return (await col.updateOne({ id, value: expected }, { $set: { value } })).matchedCount === 1;
  }
  async init(): Promise<void> {
    await (await this.#bindings()).createIndex({ id: 1 }, { unique: true });

    await (await this.#sessions()).createIndex({ sessionId: 1 }, { unique: true });
    await (await this.#grants()).createIndex({ id: 1 }, { unique: true });
    await (await this.#grants()).createIndex({ orgId: 1, ownerKind: 1, ownerId: 1 });
  }

  async dangerouslyClearAll(): Promise<void> {
    await (await this.#bindings()).deleteMany({});

    await (await this.#sessions()).deleteMany({});
    await (await this.#grants()).deleteMany({});
  }

  async getSession(sessionId: string) {
    const doc = await (await this.#sessions()).findOne({ sessionId });
    return doc ? docToSession(doc) : null;
  }

  async saveSession(s: VaultSession) {
    await (
      await this.#sessions()
    ).replaceOne(
      { sessionId: s.sessionId },
      { ...structuredClone(s), updatedAt: new Date() },
      { upsert: true, ignoreUndefined: true },
    );
  }

  async insertGrant(g: StorageVaultGrant) {
    await (await this.#grants()).insertOne(structuredClone(g), { ignoreUndefined: true });
  }

  async listActiveGrants({ orgId, ownerKind, ownerId }: StorageVaultOwnerKey) {
    const docs = await (
      await this.#grants()
    )
      .find({ orgId, ownerKind, ownerId, revokedAt: null })
      .sort({ createdAt: 1 })
      .toArray();
    return docs.map(docToGrant);
  }

  async listActiveGrantsForOwners({ orgId, owners }: { orgId: string; owners: { kind: string; id: string }[] }) {
    if (owners.length === 0) return [];
    const docs = await (
      await this.#grants()
    )
      .find({ orgId, revokedAt: null, $or: owners.map(o => ({ ownerKind: o.kind, ownerId: o.id })) })
      .sort({ createdAt: 1 })
      .toArray();
    return docs.map(docToGrant);
  }

  async revokeGrant({
    id,
    orgId,
    ownerKind,
    ownerId,
    revokedAt,
  }: StorageVaultOwnerKey & { id: string; revokedAt: Date }) {
    const result = await (
      await this.#grants()
    ).updateOne({ id, orgId, ownerKind, ownerId, revokedAt: null }, { $set: { revokedAt } });
    return result.modifiedCount > 0;
  }
}
