/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { MastraBase } from '@internal/core/base';
import { RegisteredLogger } from '@internal/core/logger';
import { hostMatches, InMemoryVaultStore } from './in-memory-store';
import { bind } from './sandbox';
import type { VaultBinding, VaultBindingOptions, VaultSandboxOptions, VaultSandboxBinding } from './sandbox';
import { HmacGrantSigner, mintSessionToken, verifySessionToken } from './token';
import type {
  ConnectionProvider,
  CredentialSource,
  GrantSigner,
  NewVaultGrant,
  ResolvedCredential,
  VaultAuditRecord,
  VaultDecision,
  VaultGrant,
  VaultSession,
  VaultStore,
  VaultSubject,
} from './types';

/** Headers a caller may never set or receive through the vault. */
/** Header carrying the vault session token on proxied requests. Never forwarded upstream. */
export const VAULT_TOKEN_HEADER = 'x-mastra-vault-token';

const STRIPPED_REQUEST_HEADERS = ['authorization', 'cookie', 'proxy-authorization', VAULT_TOKEN_HEADER];
/** Re-resolve cached credentials this long before they expire. */
const REFRESH_MARGIN_MS = 60_000;
/** Largest request body the proxy will buffer or forward. Larger bodies return HTTP 413. */
export const DEFAULT_VAULT_MAX_BODY_BYTES = 1_048_576;

/** Shared by `Vault.fetch` and the proxy route. Invalid lengths count as over the limit; a missing header does not. */
export function contentLengthExceeds(header: string | null, maxBytes: number): boolean {
  if (header == null || header === '') return false;
  if (!/^\d+$/.test(header)) return true;
  const value = Number(header);
  return !Number.isSafeInteger(value) || value > maxBytes;
}

function isBodyTooLarge(error: unknown): boolean {
  return error instanceof Error && (error.message === 'body_too_large' || isBodyTooLarge(error.cause));
}

function capStream(stream: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  const reader = stream.getReader();
  let total = 0;
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read();
        if (done) {
          controller.close();
          return;
        }
        total += value.byteLength;
        if (total > maxBytes) {
          await reader.cancel();
          controller.error(new Error('body_too_large'));
          return;
        }
        controller.enqueue(value);
      } catch (error) {
        controller.error(error);
      }
    },
    cancel(reason) {
      return reader.cancel(reason);
    },
  });
}

/** Read at most `maxBytes`. Throws before allocating when `Content-Length` already exceeds the cap. */
async function readCappedBody(request: Request, maxBytes: number): Promise<ArrayBuffer> {
  if (contentLengthExceeds(request.headers.get('content-length'), maxBytes)) {
    throw new Error('body_too_large');
  }
  const reader = request.body!.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      total += value.byteLength;
      if (total > maxBytes) throw new Error('body_too_large');
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out.buffer;
}

export interface VaultOptions {
  /** Defaults to configured Mastra storage, or memory when standalone. */
  store?: VaultStore;
  /** Defaults to HMAC keyed by `MASTRA_VAULT_KEY`, or an ephemeral key (tokens die with the process). */
  signer?: GrantSigner;
  /** Credential sources referenced by `{ type: 'source' }` grants. */
  sources?: CredentialSource[];
  connections?: ConnectionProvider[];
  /** Extra restriction on top of grant hosts. When set, nothing outside this list is ever forwarded. */
  allowedHosts?: string[];
  /** Allow `http:` upstreams. Off by default; only for local development against plain-HTTP services. */
  allowInsecureHttp?: boolean;
  onAudit?: (record: VaultAuditRecord) => void;
  fetch?: typeof fetch;
  /**
   * Max request body accepted by `fetch` and the proxy route. Defaults to 1 MiB.
   * Declared or counted bodies over the limit return HTTP 413 before they are forwarded.
   */
  maxBodyBytes?: number;
  /** Token payload field carrying the session id. Defaults to `sid`; set it to keep an existing issuer's tokens valid. */
  tokenClaim?: string;
}

type PersonalScope = { organizationId: string; userId: string };
function personalOwner({ organizationId, userId }: PersonalScope) {
  if (!organizationId || !userId) throw new Error('Vault grants require organizationId and userId');
  return { orgId: organizationId, owner: { kind: 'user' as const, id: userId } };
}

/**
 * Credential broker. Runs, tools and sandboxes hold only a session token; the
 * vault resolves the session's grant for the target host (agent, then user,
 * then org) and attaches the credential upstream, so secrets never reach the
 * model, tool code or sandbox.
 */
export class Vault extends MastraBase {
  #store?: VaultStore;

  get store(): VaultStore {
    return (this.#store ??= new InMemoryVaultStore());
  }

  /** @internal Preserve explicit stores and sessions created before registration. */
  __registerDefaultStore(create: () => VaultStore) {
    this.#store ??= create();
  }
  #signer: GrantSigner;
  #connections = new Map<string, ConnectionProvider>();
  #sources: Map<string, CredentialSource>;
  #opts: VaultOptions;
  #fetch: typeof fetch;
  #cache = new Map<string, ResolvedCredential>();

  constructor(opts: VaultOptions = {}) {
    super({ component: RegisteredLogger.AUTH, name: 'Vault' });
    this.#opts = opts;
    this.#store = opts.store;
    this.#signer = opts.signer ?? defaultSigner(msg => this.logger.warn(msg));
    for (const provider of opts.connections ?? []) {
      if (this.#connections.has(provider.id)) throw new Error('Duplicate Vault connection provider id');
      this.#connections.set(provider.id, provider);
    }
    const connections = [...this.#connections.values()].map(
      (provider): CredentialSource => ({
        id: `connection:${provider.id}`,
        async resolve({ grant, session, request }) {
          if (grant.credential.type !== 'source') throw new Error('Expected connection grant');
          const { connectionId, integrationId } = grant.credential.params;
          if (typeof connectionId !== 'string' || typeof integrationId !== 'string')
            throw new Error('Invalid connection reference');
          const { headers } = await provider.authorize({
            connection: { providerId: provider.id, connectionId, integrationId },
            session,
            request,
          });
          // Recheck connection membership on every request, including after disconnect.
          return { headers };
        },
      }),
    );
    const sources = [...(opts.sources ?? []), ...connections];
    this.#sources = new Map(sources.map(s => [s.id, s]));
    if (this.#sources.size !== sources.length) throw new Error('Duplicate Vault credential source id');
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  /** Body limit used by `fetch` and `vaultProxyRoutes`. */
  get maxBodyBytes(): number {
    return this.#opts.maxBodyBytes ?? DEFAULT_VAULT_MAX_BODY_BYTES;
  }

  /** Store a session and return the token to hand to the run or sandbox. */
  async startSession(session: Omit<VaultSession, 'active' | 'sessionId'> & { sessionId?: string }): Promise<string> {
    if (!this.store.saveSession) throw new Error('This vault store does not manage sessions; use mintToken');
    const sessionId = session.sessionId ?? crypto.randomUUID();
    await this.store.saveSession({ ...session, sessionId, active: true });
    return this.mintToken({ sessionId });
  }

  async endSession({ sessionId, reason }: { sessionId: string; reason?: string }): Promise<void> {
    const session = await this.store.getSession({ sessionId });
    if (!session) return;
    if (!this.store.saveSession) throw new Error('This vault store does not manage sessions');
    await this.store.saveSession({ ...session, active: false, ...(reason && { inactiveReason: reason }) });
    for (const key of this.#cache.keys()) if (key.endsWith(`:${sessionId}`)) this.#cache.delete(key);
  }

  /** Token for an existing session. Carries only the session id. */
  mintToken({ sessionId }: { sessionId: string }): Promise<string> {
    return mintSessionToken(sessionId, this.#signer, this.#opts.tokenClaim);
  }

  bind(options: VaultBindingOptions): Promise<VaultBinding> {
    if (!this.#opts.onAudit) return Promise.reject(new Error('Vault bindings require onAudit'));
    return bind(this, options, VAULT_TOKEN_HEADER, this.#connections);
  }

  bindSandbox(options: VaultSandboxOptions): Promise<VaultSandboxBinding> {
    const { sandboxId, ...rest } = options;
    return this.bind({ ...rest, target: { type: 'sandbox', id: sandboxId } });
  }

  readonly grants = {
    create: ({
      credential,
      ...scope
    }: PersonalScope & { credential: Pick<NewVaultGrant, 'hosts' | 'label' | 'credential'> }) =>
      this.addGrant({ ...credential, ...personalOwner(scope) }),
    list: (scope: PersonalScope) => this.store.listGrants(personalOwner(scope)),
    revoke: ({ grantId, ...scope }: PersonalScope & { grantId: string }) =>
      this.revokeGrant({ ...personalOwner(scope), grantId }),
  };

  async addGrant(grant: NewVaultGrant): Promise<VaultGrant> {
    if (grant.credential.type === 'source' && this.#isGeneratedConnectionSource(grant.credential.source)) {
      throw new Error('Use a binding connection reference');
    }
    if (grant.credential.type === 'source' && !this.#sources.has(grant.credential.source)) {
      throw new Error(`Unknown credential source "${grant.credential.source}"`);
    }
    return this.store.addGrant(grant);
  }

  #isGeneratedConnectionSource(source: string) {
    const prefix = 'connection:';
    return source.startsWith(prefix) && this.#connections.has(source.slice(prefix.length));
  }

  revokeGrant({ owner, orgId, grantId }: { owner: VaultSubject; orgId: string; grantId: string }): Promise<boolean> {
    for (const key of this.#cache.keys()) if (key.startsWith(`${grantId}:`)) this.#cache.delete(key);
    return this.store.revokeGrant({ owner, orgId, grantId });
  }

  /**
   * Decide whether `token` may call `method url`, and with which headers.
   * Use this when you forward the request yourself; otherwise use `fetch`.
   */
  async check({
    token,
    request,
    forceRefresh = false,
  }: {
    token: string | null | undefined;
    request: { method: string; url: URL };
    forceRefresh?: boolean;
  }): Promise<VaultDecision> {
    if (!token) return { ok: false, status: 401, rejection: 'missing_token' };
    const verified = await verifySessionToken(token, this.#signer, this.#opts.tokenClaim);
    if (!verified.ok) return { ok: false, status: 401, rejection: verified.reason };
    const { sessionId } = verified;
    const deny = (status: 401 | 403 | 502, rejection: Exclude<VaultDecision, { ok: true }>['rejection']) =>
      ({ ok: false, status, rejection, sessionId }) as const;

    const { url } = request;
    const schemeOk = url.protocol === 'https:' || (this.#opts.allowInsecureHttp && url.protocol === 'http:');
    const listed = !this.#opts.allowedHosts || this.#opts.allowedHosts.some(p => hostMatches(p, url.hostname));
    if (!schemeOk || !listed || url.username || url.password) return deny(403, 'host_not_allowed');

    const session = await this.store.getSession({ sessionId });
    if (!session) return deny(401, 'not_found');
    const expiry = session.metadata?.vaultExpiresAt;
    if (!session.active || (expiry !== undefined && !(Number(expiry) > Date.now()))) {
      return { ...deny(401, 'inactive'), ...(session.inactiveReason && { detail: session.inactiveReason }) };
    }

    const bindingId = session.metadata?.vaultBindingId;
    const owners: VaultSubject[] = bindingId
      ? [{ kind: session.metadata?.vaultTarget === 'server' ? 'server' : 'sandbox', id: bindingId }]
      : [session.agent, session.user, { kind: 'org', id: session.orgId } as const].filter(
          (s): s is VaultSubject => !!s,
        );
    const match = await this.store.findGrant({ orgId: session.orgId, owners, host: url.hostname });
    if (!match) return deny(403, 'no_credential');
    const { grant } = match;

    if (grant.credential.type === 'static') {
      if (match.secret === undefined) return deny(403, 'no_credential');
      const { header, prefix = '' } = grant.credential;
      return { ok: true, session, grant, headers: { [header]: `${prefix}${match.secret}` } };
    }

    const source = this.#sources.get(grant.credential.source);
    if (!source) return deny(502, 'source_failed');
    const revision = session.metadata?.[`refresh:${grant.id}`];
    const cacheKey = `${grant.id}:${url.host}:${revision ?? ''}:${session.sessionId}`;
    const cached = this.#cache.get(cacheKey);
    if (!forceRefresh && cached?.expiresAt && cached.expiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) {
      return { ok: true, session, grant, headers: cached.headers };
    }
    try {
      const resolved = await source.resolve({
        grant,
        session,
        request,
        forceRefresh: forceRefresh || (!!revision && !cached),
      });
      if (resolved.expiresAt) this.#cache.set(cacheKey, resolved);
      else this.#cache.delete(cacheKey);
      return { ok: true, session, grant, headers: resolved.headers };
    } catch (err) {
      this.logger.warn(`Vault credential source "${source.id}" failed`, { error: err });
      return { ...deny(502, 'source_failed'), error: err };
    }
  }

  /** Forward `request` upstream with the session's credential attached. */
  async fetch({ token, request }: { token: string | null | undefined; request: Request }): Promise<Response> {
    const url = new URL(request.url);
    const target = { method: request.method, url };
    const audit = (status: number, extra: Partial<VaultAuditRecord>) =>
      this.#opts.onAudit?.({
        at: new Date(),
        method: request.method,
        host: url.host,
        path: url.pathname,
        status,
        ...extra,
      });

    const maxBodyBytes = this.maxBodyBytes;
    // Read the header only. Touching `request.body` starts the stream.
    if (contentLengthExceeds(request.headers.get('content-length'), maxBodyBytes)) {
      await audit(413, {});
      return Response.json({ error: 'Request body too large' }, { status: 413 });
    }

    let decision = await this.check({ token, request: target });
    if (!decision.ok) {
      await audit(decision.status, { sessionId: decision.sessionId, rejection: decision.rejection });
      return Response.json({ error: `vault: ${decision.rejection}` }, { status: decision.status });
    }

    // Source grants buffer so a 401 can replay once. Static grants stream when Content-Length is
    // already within the cap, and still abort if the stream exceeds it. An undeclared length is
    // counted before forward so it cannot bypass the cap.
    const declaredLength = request.headers.get('content-length');
    const canStream = decision.grant.credential.type !== 'source' && declaredLength != null && declaredLength !== '';
    let body: ArrayBuffer | ReadableStream<Uint8Array> | undefined;
    if (request.body) {
      try {
        body = canStream ? capStream(request.body, maxBodyBytes) : await readCappedBody(request, maxBodyBytes);
      } catch (error) {
        if (isBodyTooLarge(error)) {
          await audit(413, { sessionId: decision.session.sessionId, grantId: decision.grant.id });
          return Response.json({ error: 'Request body too large' }, { status: 413 });
        }
        throw error;
      }
    }
    const send = (headers: Record<string, string>) => {
      const out = new Headers(request.headers);
      for (const h of STRIPPED_REQUEST_HEADERS) out.delete(h);
      for (const [k, v] of Object.entries(headers)) out.set(k, v);
      const init: RequestInit & { duplex?: 'half' } = {
        method: request.method,
        headers: out,
        body,
        redirect: 'manual',
      };
      if (body instanceof ReadableStream) init.duplex = 'half';
      return this.#fetch(url, init);
    };

    const forward = async (approved: Extract<VaultDecision, { ok: true }>) => {
      const { session, grant } = approved;
      const bindingId = session.metadata?.vaultBindingId;
      const fields: Partial<VaultAuditRecord> = {
        sessionId: session.sessionId,
        orgId: session.orgId,
        grantId: grant.id,
      };
      if (bindingId) {
        if (!this.#opts.onAudit) throw new Error('Vault bindings require onAudit');
        fields.bindingId = bindingId;
        fields.target = session.metadata?.vaultTarget === 'server' ? 'server' : 'sandbox';
        await audit(200, { ...fields, phase: 'forward' });
        fields.phase = 'result';
      }
      let response: Response;
      try {
        response = await send(approved.headers);
      } catch (error) {
        if (isBodyTooLarge(error)) {
          await audit(413, fields);
          return Response.json({ error: 'Request body too large' }, { status: 413 });
        }
        await audit(502, fields);
        throw error;
      }
      await audit(response.status, fields);
      return response;
    };
    let upstream = await forward(decision);
    if (upstream.status === 401 && decision.grant.credential.type === 'source') {
      const retry = await this.check({ token, request: target, forceRefresh: true });
      if (retry.ok) {
        await upstream.body?.cancel();
        decision = retry;
        upstream = await forward(retry);
      }
    }
    const headers = new Headers(upstream.headers);
    for (const name of [...STRIPPED_REQUEST_HEADERS, 'set-cookie', ...Object.keys(decision.headers)])
      headers.delete(name);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }
}

function defaultSigner(warn: (msg: string) => void): GrantSigner {
  const key = globalThis.process?.env?.MASTRA_VAULT_KEY;
  if (key) return new HmacGrantSigner([{ id: 'env', secret: key }]);
  warn('MASTRA_VAULT_KEY is not set; vault tokens are signed with an ephemeral key and stop working on restart');
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return new HmacGrantSigner([
    { id: 'ephemeral', secret: Array.from(bytes, b => b.toString(16).padStart(2, '0')).join('') },
  ]);
}
