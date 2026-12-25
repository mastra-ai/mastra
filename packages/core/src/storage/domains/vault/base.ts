import { MastraBase } from '../../../base';
import type {
  VaultAuthority,
  VaultCredential,
  VaultSession,
  VaultSessionWrite,
  VaultScope,
  VaultSubject,
} from '../../../vault/ee/index';

/** A persisted vault grant. `secretCiphertext` is encrypted by the vault before it reaches storage. */
export interface StorageVaultGrant extends StorageVaultOwnerKey, VaultAuthority {
  id: string;
  label: string;
  hosts: string[];
  credential: VaultCredential;
  /** Covered by the grant MAC. Adapters must return `undefined`, not `null`, when absent. */
  delegateAgentId?: string;
  /** Covered by the grant MAC. Adapters must return `undefined`, not `null`, when absent. */
  approvedAgentIds?: string[];
  /** Covered by the grant MAC. Adapters must return `undefined`, not `null`, when absent. */
  expiresAt?: Date;
  secretCiphertext?: string;
  createdAt: Date;
  revokedAt?: Date;
}

export interface StorageVaultOwnerKey extends VaultScope {
  ownerKind: VaultSubject['kind'];
  ownerId: string;
}

/** Stores sessions, grants and opaque broker-signed binding records. The caller handles encryption and host matching. */
export abstract class VaultStorage extends MastraBase {
  constructor() {
    super({ component: 'STORAGE', name: 'VAULT' });
  }

  abstract init(): Promise<void>;

  abstract getBinding(input: { id: string }): Promise<string | null>;
  abstract compareAndSetBinding(input: { id: string; expected: string | null; value: string }): Promise<boolean>;
  abstract getSession(input: { sessionId: string }): Promise<VaultSession | null>;

  /** Never renew a retired or expired lease. Write state and its new MAC atomically. */
  abstract compareAndSetSession(input: VaultSessionWrite): Promise<boolean>;

  /** Reject duplicate IDs, including revoked grants. */
  abstract insertGrant(grant: StorageVaultGrant): Promise<void>;

  /** Active grants for one owner in the exact scope. Omitted scope fields are not wildcards. */
  abstract listActiveGrants(owner: StorageVaultOwnerKey): Promise<StorageVaultGrant[]>;

  /** Active grants in the exact scope, grouped in the supplied owner priority order. */
  abstract listActiveGrantsForOwners(
    input: VaultScope & {
      owners: readonly VaultSubject[];
    },
  ): Promise<StorageVaultGrant[]>;

  /** Active binding grants in the org whose credential is `{ type: 'parent', grantId: parentGrantId }`, oldest first. */
  abstract listActiveLinkedGrants(input: { orgId: string; parentGrantId: string }): Promise<StorageVaultGrant[]>;

  /**
   * Atomically set `revokedAt`, `keyId`, and `mac` only if the active grant matches
   * the owner, scope, ID, and `expectedMac`. Otherwise return false without writing.
   */
  abstract revokeGrant(
    input: StorageVaultOwnerKey & VaultAuthority & { id: string; revokedAt: Date; expectedMac: string },
  ): Promise<boolean>;

  abstract dangerouslyClearAll(): Promise<void>;
}
