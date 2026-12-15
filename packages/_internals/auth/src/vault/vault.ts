/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { MastraBase } from '@internal/core/base';
import { RegisteredLogger } from '@internal/core/logger';
import type { AgentIdentity } from '../identity/agent-identity';
import { hostMatches, InMemoryVaultStore } from './in-memory-store';
import { bind } from './sandbox';
import type { VaultBinding, VaultBindingOptions, VaultSandboxOptions, VaultSandboxBinding } from './sandbox';
import { HmacGrantSigner, mintSessionToken, verifySessionToken } from './token';
import type {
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
function stripTransportHeaders(headers: Headers) {
  for (const name of (headers.get('connection') ?? '').split(',')) {
    const key = name.trim();
    if (/^[a-z0-9!#$%&'*+.^_`|~-]+$/i.test(key)) headers.delete(key);
  }
  for (const name of [
    'connection',
    'keep-alive',
    'proxy-connection',
    'proxy-authenticate',
    'te',
    'trailer',
    'transfer-encoding',
    'upgrade',
    ...STRIPPED_REQUEST_HEADERS,
  ])
    headers.delete(name);
}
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
      if (total > maxBytes) {
        void reader.cancel().catch(() => {});
        throw new Error('body_too_large');
      }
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
  /** Trusted deployment scope for automatic tool sessions. */
  toolScope?: { projectId: string; environmentId: string };
  serverIdentity?: { identity: Pick<AgentIdentity, 'verifyToken'>; audience: string; requiredScopes?: string[] };
  /** Defaults to configured Mastra storage, or memory when standalone. */
  store?: VaultStore;
  /** Defaults to HMAC keyed by `MASTRA_VAULT_KEY`, or an ephemeral key (tokens die with the process). */
  signer?: GrantSigner;
  /** Credential sources referenced by `{ type: 'source' }` grants. */
  sources?: CredentialSource[];
  /** Extra restriction on top of grant hosts. When set, nothing outside this list is ever forwarded. */
  allowedHosts?: string[];
  /** Allow `http:` on the default port. Off by default; only for local development. A non-default port is never forwarded. */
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
  #sources: Map<string, CredentialSource>;
  #opts: VaultOptions;
  readonly toolScope?: Readonly<VaultOptions['toolScope']>;
  #fetch: typeof fetch;
  #cache = new Map<string, ResolvedCredential>();

  constructor(opts: VaultOptions = {}) {
    super({ component: RegisteredLogger.AUTH, name: 'Vault' });
    if (opts.toolScope) this.toolScope = Object.freeze({ ...opts.toolScope });
    if (opts.maxBodyBytes !== undefined && (!Number.isSafeInteger(opts.maxBodyBytes) || opts.maxBodyBytes < 0))
      throw new Error('maxBodyBytes must be a nonnegative safe integer');
    this.#opts = { ...opts };
    this.#store = opts.store;
    this.#signer = opts.signer ?? defaultSigner(msg => this.logger.warn(msg));
    this.#sources = new Map((opts.sources ?? []).map(s => [s.id, s]));
    if (this.#sources.size !== opts.sources?.length && opts.sources)
      throw new Error('Duplicate Vault credential source id');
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
    if (session.sessionId !== undefined && (!sessionId || (await this.store.getSession({ sessionId }))))
      throw new Error('Vault session ID unavailable');
    const token = await this.mintToken({ sessionId });
    await this.store.saveSession({ ...session, sessionId, active: true });
    return token;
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
    if (options.delivery?.type === 'identity' && !this.#opts.serverIdentity?.audience.trim())
      throw new Error('Missing server identity verifier');
    if (!this.#opts.onAudit) return Promise.reject(new Error('Vault bindings require onAudit'));
    return bind(this, options, VAULT_TOKEN_HEADER);
  }

  async getBinding({ bindingId, ...options }: VaultBindingOptions & { bindingId: string }): Promise<VaultBinding> {
    if (options.delivery?.type === 'identity' && !this.#opts.serverIdentity?.audience.trim())
      throw new Error('Missing server identity verifier');
    if (!bindingId || !this.#opts.onAudit) throw new Error('Vault binding unavailable');
    return bind(this, options, VAULT_TOKEN_HEADER, bindingId);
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
    if (grant.credential.type === 'source' && !this.#sources.has(grant.credential.source)) {
      throw new Error(`Unknown credential source "${grant.credential.source}"`);
    }
    return this.store.addGrant(grant);
  }

  revokeGrant({ owner, orgId, grantId }: { owner: VaultSubject; orgId: string; grantId: string }): Promise<boolean> {
    for (const key of this.#cache.keys()) if (key.startsWith(`${grantId}:`)) this.#cache.delete(key);
    return this.store.revokeGrant({ owner, orgId, grantId });
  }

  /**
   * Decide whether `token` may call `method url`, and with which headers.
   * Use this when you forward the request yourself; otherwise use `fetch`.
   */
  async #verifyServer(value: string) {
    const denied = { ok: false, reason: 'bad_signature' } as const;
    const config = this.#opts.serverIdentity;
    const match = /^agent:([a-f0-9-]{36}):(.+)$/.exec(value);
    if (!config?.audience.trim() || !match) return denied;
    const [, id, token] = match;
    const agent = await config.identity.verifyToken({
      token: token!,
      audience: config.audience,
      requiredScopes: config.requiredScopes,
    });
    if (!agent?.subject || agent.actingFor || !agent.expiresAt || !(agent.expiresAt.getTime() > Date.now()))
      return denied;
    const raw = await this.store.getBinding?.({ id: id! });
    const sessionId = raw && JSON.parse(raw).sessionId;
    if (typeof sessionId !== 'string') return denied;
    const session = await this.store.getSession({ sessionId });
    if (
      !session ||
      session.metadata?.vaultTarget !== 'server' ||
      session.metadata.vaultBindingId !== id ||
      session.metadata.vaultAgentSubject !== agent.subject ||
      session.orgId !== agent.organizationId ||
      (agent.agentId && session.agent?.id !== agent.agentId)
    )
      return denied;
    return { ok: true, sessionId } as const;
  }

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
    const identity = token.startsWith('agent:');
    const verified = identity
      ? await this.#verifyServer(token)
      : await verifySessionToken(token, this.#signer, this.#opts.tokenClaim);
    if (!verified.ok) return { ok: false, status: 401, rejection: verified.reason };
    const { sessionId } = verified;
    const deny = (status: 401 | 403 | 502, rejection: Exclude<VaultDecision, { ok: true }>['rejection']) =>
      ({ ok: false, status, rejection, sessionId }) as const;

    const { url } = request;
    const schemeOk = url.protocol === 'https:' || (this.#opts.allowInsecureHttp && url.protocol === 'http:');
    const listed = !this.#opts.allowedHosts || this.#opts.allowedHosts.some(p => hostMatches(p, url.hostname));
    // Same rule as the remote client: attach a credential only on the scheme's default port.
    // `URL.port` is empty for https:443 and http:80, including when that port is written explicitly.
    // Reject before session or grant lookup so a hostname grant cannot cover another port.
    if (!schemeOk || url.port !== '' || !listed || url.username || url.password) return deny(403, 'host_not_allowed');

    const session = await this.store.getSession({ sessionId });
    if (!session) return deny(401, 'not_found');
    if (Boolean(session.metadata?.vaultAgentSubject) !== identity) return deny(401, 'bad_signature');
    const expiry = session.metadata?.vaultExpiresAt;
    if (!session.active || (expiry !== undefined && !(Number(expiry) > Date.now()))) {
      return { ...deny(401, 'inactive'), ...(session.inactiveReason && { detail: session.inactiveReason }) };
    }

    const bindingId = session.metadata?.vaultBindingId;
    let revisions: Record<string, string> | undefined;
    if (bindingId) {
      const raw = await this.store.getBinding?.({ id: bindingId });
      const record = raw && JSON.parse(raw);
      if (!record || record.sessionId !== sessionId) return deny(401, 'inactive');
      revisions = record.revisions;
    }
    const owners: VaultSubject[] = bindingId
      ? [{ kind: session.metadata?.vaultTarget === 'server' ? 'server' : 'sandbox', id: bindingId }]
      : [session.agent, session.user, { kind: 'org', id: session.orgId } as const].filter(
          (s): s is VaultSubject => !!s,
        );
    const projectId = session.metadata?.projectId;
    const environmentId = session.metadata?.environmentId;
    const match = await this.store.findGrant({
      orgId: session.orgId,
      owners,
      host: url.hostname,
      projectId,
      environmentId,
    });
    if (!match || match.grant.projectId !== projectId || match.grant.environmentId !== environmentId)
      return deny(403, 'no_credential');
    const { grant } = match;

    if (grant.credential.type === 'static') {
      if (match.secret === undefined) return deny(403, 'no_credential');
      const { header, prefix = '' } = grant.credential;
      return { ok: true, session, grant, headers: { [header]: `${prefix}${match.secret}` } };
    }

    const source = this.#sources.get(grant.credential.source);
    if (!source) return deny(502, 'source_failed');
    const revision = revisions?.[grant.id];
    const cacheKey = `${grant.id}:${JSON.stringify([request.method, url.href])}:${revision ?? ''}:${session.sessionId}`;
    const cached = this.#cache.get(cacheKey);
    if (!forceRefresh && cached?.expiresAt && cached.expiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) {
      return { ok: true, session, grant, headers: { ...cached.headers } };
    }
    try {
      const resolved = await source.resolve({
        grant,
        session,
        request,
        forceRefresh: forceRefresh || (!!revision && !cached),
      });
      const ttl = (resolved.expiresAt?.getTime() ?? 0) - Date.now() - REFRESH_MARGIN_MS;
      if (ttl > 0) {
        const entry = structuredClone(resolved);
        this.#cache.set(cacheKey, entry);
        const timer = setTimeout(
          () => {
            if (this.#cache.get(cacheKey) === entry) this.#cache.delete(cacheKey);
          },
          Math.min(ttl, 2_147_483_647),
        );
        timer.unref?.();
      } else this.#cache.delete(cacheKey);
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

    const authorize = async (forceRefresh = false) => {
      try {
        return await this.check({ token, request: target, forceRefresh });
      } catch {
        return { ok: false, status: 502, rejection: 'source_failed', sessionId: undefined } as const;
      }
    };
    let decision = await authorize();
    if (!decision.ok) {
      await audit(decision.status, { sessionId: decision.sessionId, rejection: decision.rejection });
      return Response.json({ error: `vault: ${decision.rejection}` }, { status: decision.status });
    }

    // A caller-provided length cannot establish the size of a stream.
    let body: ArrayBuffer | undefined;
    if (request.body) {
      try {
        body = await readCappedBody(request, maxBodyBytes);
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
      stripTransportHeaders(out);
      out.delete('host');
      for (const [k, v] of Object.entries(headers)) out.set(k, v);
      out.delete('content-length');
      const init: RequestInit = {
        signal: request.signal,
        method: request.method,
        headers: out,
        body,
        redirect: 'manual',
      };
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
        const latest = await authorize();
        if (!latest.ok || latest.session.sessionId !== session.sessionId || latest.grant.id !== grant.id) {
          const status = latest.ok ? 403 : latest.status;
          await audit(status, fields);
          return Response.json({ error: 'Vault authorization unavailable' }, { status });
        }
        approved = latest;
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
      const retry = await authorize(true);
      if (retry.ok && retry.grant.id === decision.grant.id && retry.session.sessionId === decision.session.sessionId) {
        await upstream.body?.cancel();
        decision = retry;
        upstream = await forward(retry);
      }
    }
    const headers = new Headers(upstream.headers);
    stripTransportHeaders(headers);
    for (const name of ['set-cookie', ...Object.keys(decision.headers)]) headers.delete(name);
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
