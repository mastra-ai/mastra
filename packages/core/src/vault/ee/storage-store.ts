/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { SecretBox, hostMatches } from '@internal/auth/vault';
import type {
  NewVaultGrant,
  VaultGrant,
  VaultGrantMatch,
  VaultSession,
  VaultStore,
  VaultSubject,
} from '@internal/auth/vault';
import type { StorageVaultGrant, VaultStorage } from '../../storage/domains/vault/base';

export interface StorageVaultStoreOptions {
  storage: VaultStorage | (() => Promise<VaultStorage | undefined>);
  /** Encrypts static secrets at rest. Defaults to `MASTRA_VAULT_ENCRYPTION_KEY` (min 32 chars). */
  encryptionKey?: string;
}

const toGrant = (row: StorageVaultGrant): VaultGrant => ({
  id: row.id,
  orgId: row.orgId,
  owner: { kind: row.ownerKind as VaultSubject['kind'], id: row.ownerId },
  label: row.label,
  hosts: [...row.hosts],
  projectId: row.credential.scope?.projectId,
  environmentId: row.credential.scope?.environmentId,
  credential: structuredClone(row.credential),
  createdAt: row.createdAt,
  revokedAt: row.revokedAt,
});

/** `VaultStore` backed by a Mastra storage adapter. Static secrets are AES-GCM encrypted, bound to the grant id. */
export class StorageVaultStore implements VaultStore {
  #storage: StorageVaultStoreOptions['storage'];

  async #domain() {
    if (typeof this.#storage !== 'function') return this.#storage;
    const domain = await this.#storage();
    if (!domain) throw new Error('Configured storage does not support Vault. Supply a Vault store explicitly.');
    return domain;
  }
  #box?: SecretBox;

  constructor({ storage, encryptionKey }: StorageVaultStoreOptions) {
    this.#storage = storage;
    const key = encryptionKey ?? globalThis.process?.env?.MASTRA_VAULT_ENCRYPTION_KEY;
    if (key) this.#box = new SecretBox(key);
  }

  #requireBox(): SecretBox {
    if (!this.#box) {
      throw new Error('StorageVaultStore needs encryptionKey or MASTRA_VAULT_ENCRYPTION_KEY to store static secrets');
    }
    return this.#box;
  }

  async getBinding(input: { id: string }) {
    return (await this.#domain()).getBinding(input);
  }
  async compareAndSetBinding(input: { id: string; expected: string | null; value: string }) {
    return (await this.#domain()).compareAndSetBinding(input);
  }
  async getSession({ sessionId }: { sessionId: string }) {
    return (await this.#domain()).getSession(sessionId);
  }

  async saveSession(session: VaultSession) {
    return (await this.#domain()).saveSession(session);
  }

  async addGrant({ credential, owner, projectId, environmentId, ...rest }: NewVaultGrant): Promise<VaultGrant> {
    const id = crypto.randomUUID();
    const row: StorageVaultGrant = {
      ...rest,
      id,
      ownerKind: owner.kind,
      ownerId: owner.id,
      createdAt: new Date(),
      credential:
        credential.type === 'static'
          ? { type: 'static', header: credential.header ?? 'authorization', prefix: credential.prefix }
          : { type: 'source', source: credential.source, params: credential.params ?? {} },
      secretCiphertext: credential.type === 'static' ? await this.#requireBox().seal(credential.secret, id) : undefined,
    };
    if (projectId !== undefined || environmentId !== undefined) row.credential.scope = { projectId, environmentId };
    await (await this.#domain()).insertGrant(row);
    return toGrant(row);
  }

  async listGrants({ owner, orgId }: { owner: VaultSubject; orgId: string }) {
    const rows = await (await this.#domain()).listActiveGrants({ orgId, ownerKind: owner.kind, ownerId: owner.id });
    return rows.map(toGrant);
  }

  async revokeGrant({ owner, orgId, grantId }: { owner: VaultSubject; orgId: string; grantId: string }) {
    return (await this.#domain()).revokeGrant({
      orgId,
      ownerKind: owner.kind,
      ownerId: owner.id,
      id: grantId,
      revokedAt: new Date(),
    });
  }

  async findGrant({
    orgId,
    owners,
    host,
    projectId,
    environmentId,
  }: {
    projectId?: string;
    environmentId?: string;
    orgId: string;
    owners: VaultSubject[];
    host: string;
  }) {
    const rows = await (await this.#domain()).listActiveGrantsForOwners({ orgId, owners });
    for (const owner of owners) {
      const row = rows
        .filter(
          r =>
            r.credential.scope?.projectId === projectId &&
            r.credential.scope?.environmentId === environmentId &&
            r.ownerKind === owner.kind &&
            r.ownerId === owner.id &&
            r.hosts.some(p => hostMatches(p, host)),
        )
        .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())[0];
      if (!row) continue;
      const match: VaultGrantMatch = { grant: toGrant(row) };
      if (row.credential.type === 'static') {
        if (!row.secretCiphertext) throw new Error(`Vault grant ${row.id} has no stored secret`);
        match.secret = await this.#requireBox().open(row.secretCiphertext, row.id);
      }
      return match;
    }
    return null;
  }
}
