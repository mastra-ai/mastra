/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import type { VaultStorage } from '../../storage/domains/vault/base';
import type { SecretBoxKey } from './secret-box';
import type { CredentialSource } from './source';
export type { SecretBoxKey } from './secret-box';

/** Bindings use only their own grants. Other sessions check agent-owned, then user-owned grants. */
/** `environment` only owns grants: every agent in that environment may use them, after its own grants. */
export type VaultSubject = { kind: 'user' | 'agent' | 'environment' | 'sandbox' | 'server'; id: string };

export interface VaultScope {
  orgId: string;
  projectId?: string;
  environmentId?: string;
}

/** Trusted identity. Both IDs identify an agent acting for a user. */
export type VaultPrincipal = { userId: string; agentId?: string } | { agentId: string; userId?: string };

export type VaultTarget = { type: 'server'; serverId: string } | { type: 'sandbox'; sandboxId: string };

/** Broker-generated integrity fields. Verify the record kind, ID, scope and authority before use. */
export interface VaultAuthority {
  keyId: string;
  mac: string;
}

/** The broker must reject invalid MACs and expired leases even when active is true. */
export interface VaultSession extends VaultScope, VaultAuthority {
  expiresAt: Date;
  sessionId: string;
  principal: VaultPrincipal;
  target: VaultTarget;
  bindingId?: string;
  /** False once the session ends; every request is then refused. */
  active: boolean;
  /** Why the session is inactive (e.g. `destroyed`); returned as `detail` on rejection. */
  inactiveReason?: string;
  /** Non-authoritative provider context. Not secret. */
  metadata?: Record<string, string>;
}

/** How a grant's credential is produced. Static secrets are encrypted by Vault; sources mint at request time. */
export type VaultCredential =
  | { type: 'static'; header: string; prefix?: string }
  | { type: 'source'; source: string; params: Record<string, unknown> }
  /**
   * Binding grants only: borrow the credential of `grantId`, a user- or agent-owned grant the binding's principal
   * can use. Checked live on every request, so revoking the parent cuts the binding off immediately.
   */
  | { type: 'parent'; grantId: string };

/** Policy record: `owner` may use this credential on `hosts`. Never contains the secret. */
export interface VaultGrant extends VaultScope {
  id: string;
  owner: VaultSubject;
  label: string;
  /** Exact hosts (`api.github.com`) or one-level-or-deeper wildcards (`*.googleapis.com`). */
  hosts: string[];
  credential: VaultCredential;
  /**
   * The one agent allowed to use this user-owned grant, and only while acting for the owner. The owner alone
   * cannot use a delegated grant. Absent: only the owning user can use it; every agent is refused.
   */
  delegateAgentId?: string;
  createdAt: Date;
  revokedAt?: Date;
}

export type NewVaultCredential =
  | { type: 'static'; secret: string; header?: string; prefix?: string }
  | {
      type: 'source';
      source: string;
      params?: Record<string, unknown>;
      /** Encrypted by Vault like a static secret and handed only to the source's `resolve`. */
      secret?: string;
    }
  /** Binding grants only: borrow the credential of an active grant the binding's principal can use. */
  | { type: 'parent'; grantId: string };

export interface NewVaultGrant extends VaultScope {
  owner: VaultSubject;
  label: string;
  /**
   * Required for static grants. Source grants default to the source's hosts; when given, every pattern must
   * fall within them.
   */
  hosts?: string[];
  credential: NewVaultCredential;
  delegateAgentId?: string;
}

/** Signs and verifies session tokens without exposing key material. */
export interface GrantSigner {
  sign(data: Uint8Array<ArrayBuffer>): Promise<{ keyId: string; mac: Uint8Array<ArrayBuffer> }>;
  verify(keyId: string, data: Uint8Array<ArrayBuffer>, mac: Uint8Array<ArrayBuffer>): Promise<boolean>;
}

export interface ResolvedCredential {
  /** Headers attached to the upstream request. */
  headers: Record<string, string>;
  /** Set only for credentials reusable across methods and paths on the same host, session and grant. */
  expiresAt?: Date;
}

export interface CredentialSourceRequest {
  grant: VaultGrant;
  session: VaultSession;
  request: { method: string; url: URL };
  /** Decrypted secret stored with the grant, when it has one. */
  secret?: string;
  /** True after upstream answered 401 with a previously resolved credential. */
  forceRefresh: boolean;
}

export interface CredentialSourceAuthorization {
  scope: VaultScope;
  owner: VaultSubject;
  params: Record<string, unknown>;
}

export type VaultRejection =
  | 'missing_token'
  | 'malformed'
  | 'bad_signature'
  | 'not_found'
  | 'inactive'
  | 'host_not_allowed'
  | 'no_credential'
  | 'ambiguous_credential'
  | 'policy_denied'
  | 'runtime_not_allowed'
  | 'source_failed';

export type VaultDecision =
  | {
      ok: true;
      session: VaultSession;
      grant: VaultGrant;
      headers: Record<string, string>;
      /** When the source said the headers stop working. Absent: no known expiry. */
      expiresAt?: Date;
    }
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

type BindingContext = VaultScope & {
  /** Positive, finite lease duration in milliseconds. Defaults to five minutes. */
  session?: { ttlMs: number };
  passThroughHosts?: string[];
  env?: Record<string, string>;
  proxyUrl: string;
};

type SandboxDelivery =
  | { type: 'local' | 'remote' | 'e2b' }
  | { type: 'egressProxy'; address: string }
  | {
      type: 'daytona';
      /** Idempotently remove a secret created by another host. Required for recovery. */
      removeSecret: (input: { sessionId: string; name: string }) => Promise<void>;
      createSecret: (input: {
        token: string;
        host: string;
        sessionId: string;
      }) => Promise<{ name: string; remove: () => Promise<void> }>;
    };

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

export type VaultBindingOptions = VaultPrincipal &
  BindingContext &
  (
    | {
        target: Extract<VaultTarget, { type: 'server' }>;
        delivery?: { type: 'local' | 'remote' } | { type: 'identity'; subject: string };
      }
    | {
        target: Extract<VaultTarget, { type: 'sandbox' }>;
        delivery: SandboxDelivery;
      }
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

/** Restricted execution surface for tools. No grant management or credential access. */
export interface VaultClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

/** Insert only when absent, or replace the exact authenticated state read by the broker. */
export interface VaultSessionWrite {
  session: VaultSession;
  expectedMac: string | null;
}

export type VaultAuditHandler = (record: VaultAuditRecord) => void | Promise<void>;

/**
 * Encrypts grant secrets at rest. `aad` identifies the grant the secret belongs to: bind it into
 * the ciphertext so a sealed value cannot be moved onto another grant, and make `open` throw when
 * it does not match. `open` may also throw when this process is not allowed to decrypt.
 */
export interface VaultEncryption {
  seal(plaintext: string, aad: string): Promise<string>;
  open(sealed: string, aad: string): Promise<string>;
}

export interface VaultOptions {
  storage: VaultStorage;
  /**
   * Encrypts grant secrets. Pass a key ring to rotate: the first key seals, any key opens.
   * A bare string is the ring `[{ id: 'default', secret }]`.
   */
  encryptionKey?: string | readonly SecretBoxKey[];
  /**
   * Encrypts grant secrets with your own key service (for example a cloud KMS) instead of
   * `encryptionKey`. Cannot be combined with `encryptionKey`.
   */
  encryption?: VaultEncryption;
  serverId?: string;
  toolScope?: { projectId: string; environmentId: string };
  signer?: GrantSigner;
  sources?: CredentialSource[];
  allowedHosts?: string[];
  allowInsecureHttp?: boolean;
  onAudit?: VaultAuditHandler;
  maxBodyBytes?: number;
  tokenClaim?: string;
}

/** A grant is owned by exactly one user or one agent. */
type OwnerScope = VaultScope &
  (
    | { userId: string; agentId?: never; environmentOwned?: never }
    | { agentId: string; userId?: never; environmentOwned?: never }
    /** Owned by `environmentId`; usable by every agent acting in that exact scope. */
    | { environmentOwned: true; environmentId: string; userId?: never; agentId?: never }
  );

/** Trusted broker interface. Only the broker should see resolved credential headers. */
export interface VaultBroker {
  readonly grants: {
    create(
      input: OwnerScope & Pick<NewVaultGrant, 'hosts' | 'label' | 'credential' | 'delegateAgentId'>,
    ): Promise<VaultGrant>;
    list(input: OwnerScope): Promise<VaultGrant[]>;
    revoke(input: OwnerScope & { grantId: string }): Promise<boolean>;
  };
  bind(options: VaultBindingOptions): Promise<VaultBinding>;
  getBinding(options: VaultBindingOptions & { bindingId: string }): Promise<VaultBinding>;
  startSession(
    input: Omit<VaultSession, keyof VaultAuthority | 'active' | 'sessionId' | 'expiresAt'> & {
      sessionId?: string;
      ttlMs?: number;
    },
  ): Promise<string>;
  endSession(input: { sessionId: string; reason?: string }): Promise<void>;
  check(input: {
    token: string | null | undefined;
    request: { method: string; url: URL };
    forceRefresh?: boolean;
  }): Promise<VaultDecision>;
  fetch(input: { token: string | null | undefined; request: Request }): Promise<Response>;
}

export { Vault } from './engine';
export { CredentialSource } from './source';
export type {
  CredentialParams,
  CredentialRuntime,
  CredentialRuntimes,
  CredentialSourceConfig,
  SandboxRoute,
  SandboxRouteRequest,
  SandboxRuntime,
  SandboxSetupCommand,
  ServerRuntime,
} from './source';
export { HmacGrantSigner } from './token';
