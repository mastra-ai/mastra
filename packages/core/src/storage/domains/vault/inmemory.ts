import type { VaultSession, VaultScope, VaultSubject } from '../../../vault/ee/index';
import type { InMemoryDB } from '../inmemory-db';
import { VaultStorage } from './base';
import type { StorageVaultGrant, StorageVaultOwnerKey } from './base';

const isOwner = (g: StorageVaultGrant, o: StorageVaultOwnerKey) =>
  g.orgId === o.orgId &&
  g.projectId === o.projectId &&
  g.environmentId === o.environmentId &&
  g.ownerKind === o.ownerKind &&
  g.ownerId === o.ownerId;

export class InMemoryVaultStorage extends VaultStorage {
  private db: InMemoryDB;

  constructor({ db }: { db: InMemoryDB }) {
    super();
    this.db = db;
  }

  async init(): Promise<void> {}

  async dangerouslyClearAll(): Promise<void> {
    this.db.vaultBindings.clear();
    this.db.vaultSessions.clear();
    this.db.vaultGrants.clear();
  }

  async getBinding({ id }: { id: string }) {
    return this.db.vaultBindings.get(id) ?? null;
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    if ((this.db.vaultBindings.get(input.id) ?? null) !== input.expected) return false;
    this.db.vaultBindings.set(input.id, input.value);
    return true;
  }
  async getSession({ sessionId }: { sessionId: string }) {
    const s = this.db.vaultSessions.get(sessionId);
    return s ? structuredClone(s) : null;
  }

  async saveSession(session: VaultSession) {
    this.db.vaultSessions.set(session.sessionId, structuredClone(session));
  }

  async insertGrant(grant: StorageVaultGrant) {
    if (this.db.vaultGrants.has(grant.id)) throw new Error('Vault grant ID already exists');
    this.db.vaultGrants.set(grant.id, structuredClone(grant));
  }

  async listActiveGrants(owner: StorageVaultOwnerKey) {
    return [...this.db.vaultGrants.values()]
      .filter(g => !g.revokedAt && isOwner(g, owner))
      .map(g => structuredClone(g));
  }

  async listActiveGrantsForOwners({ owners, ...scope }: VaultScope & { owners: readonly VaultSubject[] }) {
    return owners.flatMap(o =>
      [...this.db.vaultGrants.values()]
        .filter(g => !g.revokedAt && isOwner(g, { ...scope, ownerKind: o.kind, ownerId: o.id }))
        .map(g => structuredClone(g)),
    );
  }

  async revokeGrant({ id, revokedAt, ...owner }: StorageVaultOwnerKey & { id: string; revokedAt: Date }) {
    const g = this.db.vaultGrants.get(id);
    if (!g || g.revokedAt || !isOwner(g, owner)) return false;
    g.revokedAt = new Date(revokedAt);
    return true;
  }
}
