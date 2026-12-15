/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
/** Bindings use only their own grants. Other sessions check agent, then user, then org. */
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

/** Identity established by the trusted host, independent of the execution target. */
export interface VaultPrincipal {
  orgId: string;
  userId?: string;
  agentId?: string;
}

export interface VaultSandboxOptions extends VaultPrincipal {
  sandboxId: string;
  passThroughHosts?: string[];
  env?: Record<string, string>;
  projectId?: string;
  environmentId?: string;
  proxyUrl: string;
  delivery:
    | { type: 'local' | 'remote' | 'e2b' }
    | { type: 'egressProxy'; address: string }
    | {
        type: 'daytona';
        /** Idempotently remove a secret created by another host. Required for recovery. */
        removeSecret?: (input: { sessionId: string; name: string }) => Promise<void>;
        createSecret: (input: {
          token: string;
          host: string;
          sessionId: string;
        }) => Promise<{ name: string; remove: () => Promise<void> }>;
      };
}

export interface VaultSandboxConfig {
  env: Record<string, string>;
  network?: {
    denyOut: string[];
    allowOut: string[];
    rules: Record<string, { transform: { headers: Record<string, string> } }[]>;
  };
  egressProxy?: { address: string; username: string; password: string; tls: true };
  secrets?: Record<string, string>;
  domainAllowList?: string;
  onDestroy: () => Promise<void>;
}

export type VaultBindingOptions = Omit<VaultSandboxOptions, 'sandboxId' | 'delivery'> &
  (
    | {
        target: { type: 'server'; id: string };
        delivery?: { type: 'local' | 'remote' } | { type: 'identity'; subject: string };
      }
    | { target: { type: 'sandbox'; id: string }; delivery: VaultSandboxOptions['delivery'] }
  );

export interface VaultBinding {
  readonly id: string;
  readonly config: VaultSandboxConfig;
  readonly refreshAtMs: number;
  readonly egress?: { allow: string[]; injectHeaders: Record<string, Record<string, string>> };
  grants: {
    add(input: Omit<NewVaultGrant, 'orgId' | 'owner' | 'projectId' | 'environmentId'>): Promise<VaultGrant>;
    list(): Promise<VaultGrant[]>;
    revoke(input: { grantId: string }): Promise<boolean>;
    refresh(input: { grantId: string }): Promise<void>;
  };
  taint(input: { reason: string }): Promise<void>;
  renew(): Promise<VaultSandboxConfig>;
  revoke(): Promise<void>;
}

export type VaultSandboxBinding = VaultBinding;

/** Restricted execution surface for tools. No grant management or credential access. */
export interface VaultClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export interface VaultOptions {
  toolScope?: { projectId: string; environmentId: string };
  signer?: GrantSigner;
  sources?: CredentialSource[];
  allowedHosts?: string[];
  allowInsecureHttp?: boolean;
  onAudit?: (record: VaultAuditRecord) => void | Promise<void>;
  maxBodyBytes?: number;
  tokenClaim?: string;
}

type PersonalScope = { organizationId: string; userId: string };

/** Trusted broker interface. Only the broker should see resolved credential headers. */
export interface Vault {
  readonly grants: {
    create(
      input: PersonalScope & { credential: Pick<NewVaultGrant, 'hosts' | 'label' | 'credential'> },
    ): Promise<VaultGrant>;
    list(input: PersonalScope): Promise<VaultGrant[]>;
    revoke(input: PersonalScope & { grantId: string }): Promise<boolean>;
  };
  bind(options: VaultBindingOptions): Promise<VaultBinding>;
  bindSandbox(options: VaultSandboxOptions): Promise<VaultSandboxBinding>;
  getBinding(options: VaultBindingOptions & { bindingId: string }): Promise<VaultBinding>;
  startSession(input: Omit<VaultSession, 'active' | 'sessionId'> & { sessionId?: string }): Promise<string>;
  endSession(input: { sessionId: string; reason?: string }): Promise<void>;
  check(input: {
    token: string | null | undefined;
    request: { method: string; url: URL };
    forceRefresh?: boolean;
  }): Promise<VaultDecision>;
  fetch(input: { token: string | null | undefined; request: Request }): Promise<Response>;
}
