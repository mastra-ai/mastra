import type { VaultAuthority, VaultSessionWrite, VaultScope, VaultSubject } from '../../../vault/ee/index';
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

  async compareAndSetSession({ session, expectedMac }: VaultSessionWrite) {
    const current = this.db.vaultSessions.get(session.sessionId);
    if (current ? !current.active || current.mac !== expectedMac : expectedMac !== null) return false;
    const now = Date.now();
    if (!Number.isFinite(session.expiresAt.getTime())) return false;
    if (session.active && (session.expiresAt.getTime() <= now || (current && !(current.expiresAt.getTime() > now))))
      return false;
    this.db.vaultSessions.set(session.sessionId, structuredClone(session));
    return true;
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

  async listActiveLinkedGrants({ orgId, parentGrantId }: { orgId: string; parentGrantId: string }) {
    return [...this.db.vaultGrants.values()]
      .filter(
        g =>
          !g.revokedAt && g.orgId === orgId && g.credential.type === 'parent' && g.credential.grantId === parentGrantId,
      )
      .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
      .map(g => structuredClone(g));
  }

  async revokeGrant({
    id,
    revokedAt,
    expectedMac,
    keyId,
    mac,
    ...owner
  }: StorageVaultOwnerKey & VaultAuthority & { id: string; revokedAt: Date; expectedMac: string }) {
    const g = this.db.vaultGrants.get(id);
    if (!g || g.mac !== expectedMac || g.revokedAt || !isOwner(g, owner)) return false;
    g.revokedAt = new Date(revokedAt);
    g.keyId = keyId;
    g.mac = mac;
    return true;
  }
}
