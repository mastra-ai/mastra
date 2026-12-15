/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
/** Who a grant belongs to. Lookup order for a session is agent, then user, then org. */
export type VaultSubject = { kind: 'user' | 'agent' | 'org' | 'sandbox' | 'server'; id: string };

/** The live context a run or sandbox acts for. Read from the store on every request, never from the token. */
export interface VaultSession {
  sessionId: string;
  orgId: string;
  user?: VaultSubject;
  agent?: VaultSubject;
  /** False once the session ends; every request is then refused. */
  active: boolean;
  /** Why the session is inactive (e.g. `destroyed`); returned as `detail` on rejection. */
  inactiveReason?: string;
  /** Provider-specific context (e.g. environment id) for stores and credential sources. Not secret. */
  metadata?: Record<string, string>;
}

/** How a grant's credential is produced. Static secrets are held by the store; sources mint at request time. */
export type VaultCredential =
  | { type: 'static'; header: string; prefix?: string }
  | { type: 'source'; source: string; params: Record<string, unknown> };

/** Policy record: `owner` may use this credential on `hosts`. Never contains the secret. */
export interface VaultGrant {
  projectId?: string;
  environmentId?: string;
  id: string;
  orgId: string;
  owner: VaultSubject;
  label: string;
  /** Exact hosts (`api.github.com`) or one-level-or-deeper wildcards (`*.googleapis.com`). */
  hosts: string[];
  credential: VaultCredential;
  createdAt: Date;
  revokedAt?: Date;
}

export type NewVaultCredential =
  | { type: 'static'; secret: string; header?: string; prefix?: string }
  | { type: 'source'; source: string; params?: Record<string, unknown> };

export interface NewVaultGrant {
  projectId?: string;
  environmentId?: string;
  orgId: string;
  owner: VaultSubject;
  label: string;
  hosts: string[];
  credential: NewVaultCredential;
}

/** A grant resolved for a request. `secret` is set only for static credentials. */
export interface VaultGrantMatch {
  grant: VaultGrant;
  secret?: string;
}

/** Persists sessions and grants. Implementations must encrypt static secrets at rest. */
export interface VaultStore {
  getBinding?(input: { id: string }): Promise<string | null>;
  compareAndSetBinding?(input: { id: string; expected: string | null; value: string }): Promise<boolean>;
  getSession(input: { sessionId: string }): Promise<VaultSession | null>;
  /** Optional: stores that derive sessions from elsewhere (e.g. sandbox rows) may omit it. */
  saveSession?(session: VaultSession): Promise<void>;

  addGrant(grant: NewVaultGrant): Promise<VaultGrant>;
  listGrants(input: { owner: VaultSubject; orgId: string }): Promise<VaultGrant[]>;
  revokeGrant(input: { owner: VaultSubject; orgId: string; grantId: string }): Promise<boolean>;
  /** First live grant matching `host`, trying `owners` in order. */
  findGrant(query: {
    projectId?: string;
    environmentId?: string;
    orgId: string;
    owners: VaultSubject[];
    host: string;
  }): Promise<VaultGrantMatch | null>;
}

/** Signs and verifies session tokens without exposing key material. */
export interface GrantSigner {
  sign(data: Uint8Array<ArrayBuffer>): Promise<{ keyId: string; mac: Uint8Array<ArrayBuffer> }>;
  verify(keyId: string, data: Uint8Array<ArrayBuffer>, mac: Uint8Array<ArrayBuffer>): Promise<boolean>;
}

export interface ResolvedCredential {
  /** Headers attached to the upstream request. */
  headers: Record<string, string>;
  /** When set, the vault caches the credential until shortly before this time. */
  expiresAt?: Date;
}

export interface CredentialSourceRequest {
  grant: VaultGrant;
  session: VaultSession;
  request: { method: string; url: URL };
  /** True after upstream answered 401 with a previously resolved credential. */
  forceRefresh: boolean;
}

export interface ConnectionRef {
  providerId: string;
  connectionId: string;
  integrationId: string;
}

export interface ConnectionProvider {
  readonly id: string;
  readonly orgId: string;
  allowedHosts(input: { integrationId: string }): readonly string[];
  getConnection(input: { connectionId: string; userId?: string }): Promise<ConnectionRef>;
  authorize(input: {
    connection: ConnectionRef;
    session: VaultSession;
    request: CredentialSourceRequest['request'];
  }): Promise<ResolvedCredential>;
}

/** Produces a credential at request time (OAuth brokers, cloud token exchange, agent identity, ...). */
export interface CredentialSource {
  /** Referenced by `{ type: 'source', source: id }` grants. */
  readonly id: string;
  resolve(input: CredentialSourceRequest): Promise<ResolvedCredential>;
}

export type VaultRejection =
  | 'missing_token'
  | 'malformed'
  | 'bad_signature'
  | 'not_found'
  | 'inactive'
  | 'host_not_allowed'
  | 'no_credential'
  | 'source_failed';

export type VaultDecision =
  | { ok: true; session: VaultSession; grant: VaultGrant; headers: Record<string, string> }
  | {
      ok: false;
      status: 401 | 403 | 502;
      rejection: VaultRejection;
      sessionId?: string;
      /** The session's `inactiveReason` for `inactive` rejections. */
      detail?: string;
      /** What the credential source threw, for `source_failed`. Never sent to callers by `fetch`. */
      error?: unknown;
    };

export interface VaultAuditRecord {
  phase?: 'forward' | 'result';
  bindingId?: string;
  target?: 'server' | 'sandbox';
  at: Date;
  sessionId?: string;
  orgId?: string;
  grantId?: string;
  method: string;
  host: string;
  /** Path only; query strings may carry secrets and are never recorded. */
  path: string;
  /** Upstream status, or the vault's own status on rejection. */
  status: number;
  rejection?: VaultRejection;
}
