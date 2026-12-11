/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */

/** Who a credential belongs to. Agents' own grants win over their user's. */
export type VaultSubject = { kind: 'user' | 'agent'; id: string };

/** The live context a sandbox/run acts for, read from storage on every request, never from the token. */
export interface VaultSession {
  sessionId: string;
  orgId: string;
  user?: VaultSubject;
  agent?: VaultSubject;
  /** False once the session is ended or vault is switched off; every request is then refused. */
  active: boolean;
}

/** A credential a subject has handed to the vault. The secret never leaves the vault. */
export interface VaultGrant {
  id: string;
  owner: VaultSubject;
  orgId: string;
  label: string;
  /** Upstream hosts the secret may be sent to, e.g. `api.github.com`. */
  hosts: string[];
  /** Header the secret is attached as. */
  header: string;
  /** Optional value prefix, e.g. `Bearer `. */
  prefix?: string;
  revokedAt?: Date;
}

export interface NewVaultGrant {
  owner: VaultSubject;
  orgId: string;
  label: string;
  hosts: string[];
  header?: string;
  prefix?: string;
  secret: string;
}

/** Storage for grants and sessions. Implementations encrypt secrets at rest. */
export interface VaultStore {
  addGrant(grant: NewVaultGrant): Promise<VaultGrant>;
  listGrants(owner: VaultSubject, orgId: string): Promise<VaultGrant[]>;
  revokeGrant(owner: VaultSubject, orgId: string, grantId: string): Promise<boolean>;
  /** First live grant for `host`, checking owners in order. */
  findGrant(owners: VaultSubject[], orgId: string, host: string): Promise<{ grant: VaultGrant; secret: string } | null>;
  getSession(sessionId: string): Promise<VaultSession | null>;
}

/** Signs and verifies session tokens without exposing key material. Throws mean "reject". */
export interface GrantSigner {
  sign(data: Uint8Array<ArrayBuffer>): Promise<{ keyId: string; mac: Uint8Array<ArrayBuffer> }>;
  verify(keyId: string, data: Uint8Array<ArrayBuffer>, mac: Uint8Array<ArrayBuffer>): Promise<boolean>;
}

export type VaultRejection =
  | 'missing_token'
  | 'malformed'
  | 'bad_signature'
  | 'not_found'
  | 'inactive'
  | 'host_not_allowed'
  | 'no_credential';

export interface VaultAuditRecord {
  sessionId: string;
  grantId?: string;
  method: string;
  host: string;
  /** Path only; query strings may carry secrets and are never recorded. */
  path: string;
  status: number;
  rejection?: VaultRejection;
}
