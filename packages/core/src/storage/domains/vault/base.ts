import { MastraBase } from '../../../base';
import type { VaultCredential, VaultSession } from '../../../vault/ee';

/** A persisted vault grant. `secretCiphertext` is encrypted by the vault before it reaches storage. */
export interface StorageVaultGrant {
  id: string;
  orgId: string;
  ownerKind: string;
  ownerId: string;
  label: string;
  hosts: string[];
  credential: VaultCredential & { scope?: { projectId?: string; environmentId?: string } };
  secretCiphertext?: string;
  createdAt: Date;
  revokedAt?: Date;
}

export interface StorageVaultOwnerKey {
  orgId: string;
  ownerKind: string;
  ownerId: string;
}

/**
 * Rows for the credential vault: sessions and grants. Adapters store opaque rows only;
 * encryption and host matching happen in `StorageVaultStore`.
 */
export abstract class VaultStorage extends MastraBase {
  constructor() {
    super({ component: 'STORAGE', name: 'VAULT' });
  }

  abstract init(): Promise<void>;

  abstract getBinding(input: { id: string }): Promise<string | null>;
  abstract compareAndSetBinding(input: { id: string; expected: string | null; value: string }): Promise<boolean>;
  abstract getSession(sessionId: string): Promise<VaultSession | null>;

  /** Insert or replace a session by `sessionId`. */
  abstract saveSession(session: VaultSession): Promise<void>;

  abstract insertGrant(grant: StorageVaultGrant): Promise<void>;

  /** Grants for one owner that have not been revoked. */
  abstract listActiveGrants(owner: StorageVaultOwnerKey): Promise<StorageVaultGrant[]>;

  /** Grants not yet revoked for any of `owners` in `orgId`. Used to resolve a request. */
  abstract listActiveGrantsForOwners(input: {
    orgId: string;
    owners: { kind: string; id: string }[];
  }): Promise<StorageVaultGrant[]>;

  /** Marks the grant revoked. Returns false when no active grant matched. */
  abstract revokeGrant(input: StorageVaultOwnerKey & { id: string; revokedAt: Date }): Promise<boolean>;

  abstract dangerouslyClearAll(): Promise<void>;
}
