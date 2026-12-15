/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { isEEEnabled } from '../../auth/ee/index';
import type { RequestContext } from '../../request-context';
import type { MastraCompositeStore } from '../../storage';
import { getRequestUser } from '../../utils/dynamic-argument';
import { bind } from './binding';
import { StorageVaultStore } from './storage-store';
import { HmacGrantSigner, mintSessionToken, verifySessionToken } from './token';
import type {
  VaultBindingOptions,
  VaultBroker,
  VaultClient,
  VaultPrincipal,
  VaultOptions,
  VaultStore,
  VaultAuditRecord,
  VaultSubject,
  VaultSession,
  VaultDecision,
  VaultGrant,
  GrantSigner,
  ResolvedCredential,
} from './index';
export function hostMatches(pattern: string, host: string) {
  const p = pattern.toLowerCase();
  return p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p;
}
function requireLicense() {
  if (!isEEEnabled()) throw new Error('Vault requires a Mastra Enterprise License in production');
}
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

export class Vault implements VaultBroker {
  readonly #opts: VaultOptions;
  readonly #signer: GrantSigner;
  readonly #store: VaultStore;
  #storage?: MastraCompositeStore;
  readonly #cache = new Map<string, ResolvedCredential>();
  constructor(opts: VaultOptions = {}) {
    requireLicense();
    if (opts.maxBodyBytes !== undefined && (!Number.isSafeInteger(opts.maxBodyBytes) || opts.maxBodyBytes < 0))
      throw new Error('Invalid maxBodyBytes');
    this.#opts = {
      ...opts,
      toolScope: opts.toolScope && { ...opts.toolScope },
      allowedHosts: opts.allowedHosts?.slice(),
      sources: opts.sources?.slice(),
    };
    this.#store = opts.store ?? new StorageVaultStore({ storage: async () => this.#storage?.getStore('vault') });
    this.#signer =
      opts.signer ?? new HmacGrantSigner([{ id: 'default', secret: globalThis.process?.env?.MASTRA_VAULT_KEY ?? '' }]);
  }
  /** @internal */
  __registerStorage(storage: MastraCompositeStore) {
    if (this.#opts.store) return;
    if (this.#storage && this.#storage !== storage) throw new Error('Vault already registered with different storage');
    this.#storage = storage;
  }
  #grantStore() {
    requireLicense();
    if (!this.#store.grants) throw new Error('Vault store does not support grant management');
    return this.#store.grants;
  }
  readonly grants: VaultBroker['grants'] = {
    create: ({ userId, ...grant }) =>
      this.#grantStore().addGrant({ ...grant, ...this.#opts.toolScope, owner: { kind: 'user', id: userId } }),
    list: ({ userId, ...scope }) =>
      this.#grantStore().listGrants({ ...scope, ...this.#opts.toolScope, owner: { kind: 'user', id: userId } }),
    revoke: ({ userId, ...scope }) =>
      this.#grantStore().revokeGrant({ ...scope, ...this.#opts.toolScope, owner: { kind: 'user', id: userId } }),
  };
  /** @internal */
  client(context?: RequestContext<any>): VaultClient | undefined {
    const caller = context?.getRaw('mastra__user');
    if (!caller || typeof caller !== 'object' || !('organizationId' in caller)) return;
    const orgId = caller.organizationId;
    if (typeof orgId !== 'string' || !orgId.trim()) return;
    let principal: VaultPrincipal;
    if ('kind' in caller && caller.kind === 'agent') {
      if (!('agentId' in caller) || typeof caller.agentId !== 'string' || !caller.agentId.trim()) return;
      const owner = 'actingFor' in caller ? caller.actingFor : undefined;
      if (owner !== undefined) {
        if (!owner || typeof owner !== 'object' || !('id' in owner) || typeof owner.id !== 'string' || !owner.id.trim())
          return;
        principal = { agentId: caller.agentId, userId: owner.id };
      } else principal = { agentId: caller.agentId };
    } else {
      const user = getRequestUser(context);
      if (!user?.id.trim()) return;
      principal = { userId: user.id };
    }
    const { projectId, environmentId } = this.#opts.toolScope ?? {};
    const serverId = this.#opts.serverId ?? 'mastra';
    return {
      fetch: async (input, init) => {
        const request = new Request(input, init);
        const sessionId = crypto.randomUUID();
        const token = await this.startSession({
          sessionId,
          orgId,
          projectId,
          environmentId,
          principal,
          target: { type: 'server', serverId },
        });
        try {
          return await this.fetch({ token, request });
        } finally {
          await this.endSession({ sessionId });
        }
      },
    };
  }
  bind(options: VaultBindingOptions) {
    requireLicense();
    return bind(this, this.#store, options, VAULT_TOKEN_HEADER);
  }
  getBinding(options: VaultBindingOptions & { bindingId: string }) {
    requireLicense();
    return bind(this, this.#store, options, VAULT_TOKEN_HEADER, options.bindingId);
  }
  async startSession(session: Omit<VaultSession, 'active' | 'sessionId'> & { sessionId?: string }): Promise<string> {
    requireLicense();
    if (!this.#store.saveSession) throw new Error('This vault store does not manage sessions; use mintToken');
    const sessionId = session.sessionId ?? crypto.randomUUID();
    if (session.sessionId !== undefined && (!sessionId || (await this.#store.getSession({ sessionId }))))
      throw new Error('Vault session ID unavailable');
    const token = await this.mintToken({ sessionId });
    await this.#store.saveSession({ ...session, sessionId, active: true });
    return token;
  }

  async endSession({ sessionId, reason }: { sessionId: string; reason?: string }): Promise<void> {
    const session = await this.#store.getSession({ sessionId });
    if (!session) return;
    if (!this.#store.saveSession) throw new Error('This vault store does not manage sessions');
    await this.#store.saveSession({ ...session, active: false, ...(reason && { inactiveReason: reason }) });
    for (const key of this.#cache.keys()) if (key.endsWith(`:${sessionId}`)) this.#cache.delete(key);
  }

  /** Token for an existing session. Carries only the session id. */
  mintToken({ sessionId }: { sessionId: string }): Promise<string> {
    return mintSessionToken(sessionId, this.#signer, this.#opts.tokenClaim);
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
    requireLicense();
    const verified = await verifySessionToken(token, this.#signer, this.#opts.tokenClaim);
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

    const session = await this.#store.getSession({ sessionId });
    if (!session) return deny(401, 'not_found');

    if (!session.active || session.sessionId !== sessionId)
      return { ...deny(401, 'inactive'), detail: session.inactiveReason };
    const { orgId, projectId, environmentId, principal, target, bindingId } = session;
    const scope = { orgId, projectId, environmentId };
    const owners: VaultSubject[] = [];
    let revisions: Record<string, string> | undefined;
    if (bindingId !== undefined) {
      const raw = await this.#store.bindings?.getBinding({ id: bindingId });
      const record = raw ? JSON.parse(raw) : null;
      revisions = record?.revisions;
      if (record?.sessionId !== sessionId || !(Number(session.metadata?.vaultExpiresAt) > Date.now()))
        return deny(401, 'inactive');
      owners.push({ kind: target.type, id: bindingId });
    } else {
      if (principal.agentId) owners.push({ kind: 'agent', id: principal.agentId });
      if (principal.userId) owners.push({ kind: 'user', id: principal.userId });
      owners.push({ kind: 'org', id: orgId });
    }
    let grant: VaultGrant;
    let secret: string | undefined;
    if (this.#opts.authorization) {
      const result = await this.#opts.authorization.authorize({
        scope,
        principal,
        target,
        bindingId,
        request: { method: request.method, url: new URL(url) },
      });
      if (!result.ok || result.grant.credential.type !== 'source') return deny(403, 'policy_denied');
      grant = result.grant;
    } else {
      const match = await this.#store.grants?.findGrant({ ...scope, owners, host: url.hostname });
      if (!match) return deny(403, 'no_credential');
      grant = match.grant;
      secret = match.secret;
    }
    if (
      grant.revokedAt ||
      grant.orgId !== orgId ||
      grant.projectId !== projectId ||
      grant.environmentId !== environmentId ||
      !owners.some(o => o.kind === grant.owner.kind && o.id === grant.owner.id) ||
      !grant.hosts.some(h => hostMatches(h, url.hostname))
    )
      return deny(403, 'policy_denied');
    if (grant.credential.type === 'static') {
      if (secret === undefined) return deny(403, 'no_credential');
      const { header, prefix = '' } = grant.credential;
      return { ok: true, session, grant, headers: { [header]: `${prefix}${secret}` } };
    }

    const credential = grant.credential;
    const source = this.#opts.sources?.find(s => s.id === credential.source);
    if (!source) return deny(502, 'source_failed');
    const cacheKey =
      JSON.stringify([grant.id, revisions?.[grant.id], credential, request.method, url.href]) + ':' + sessionId;
    const cached = this.#cache.get(cacheKey);
    if (!forceRefresh && cached?.expiresAt && cached.expiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) {
      return { ok: true, session, grant, headers: { ...cached.headers } };
    }
    try {
      const resolved = await source.resolve({
        grant,
        session,
        request,
        forceRefresh,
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

    const maxBodyBytes = this.#opts.maxBodyBytes ?? DEFAULT_VAULT_MAX_BODY_BYTES;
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
      return fetch(url, init);
    };

    const forward = async (approved: Extract<VaultDecision, { ok: true }>, refreshed = false) => {
      const { session, grant } = approved;
      const bindingId = session.bindingId;
      const fields: Partial<VaultAuditRecord> = {
        sessionId: session.sessionId,
        orgId: session.orgId,
        grantId: grant.id,
      };
      if (request.body || this.#opts.onAudit || bindingId !== undefined) {
        if (bindingId !== undefined && !this.#opts.onAudit) throw new Error('Vault bindings require onAudit');
        fields.bindingId = bindingId;
        fields.target = session.target.type;
        await audit(200, { ...fields, phase: 'forward' });
        fields.phase = 'result';
        const latest = await authorize(refreshed);
        if (!latest.ok || latest.session.sessionId !== session.sessionId || latest.grant.id !== grant.id) {
          const status = latest.ok ? 403 : latest.status;
          await audit(status, fields);
          return Response.json({ error: 'Vault authorization unavailable' }, { status });
        }
        decision = latest;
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
      // When forwarding rechecks authority, force refresh only on that final check.
      const retry = await authorize(!request.body && !this.#opts.onAudit && decision.session.bindingId === undefined);
      if (retry.ok && retry.grant.id === decision.grant.id && retry.session.sessionId === decision.session.sessionId) {
        await upstream.body?.cancel();
        decision = retry;
        upstream = await forward(retry, true);
      }
    }
    const headers = new Headers(upstream.headers);
    stripTransportHeaders(headers);
    for (const name of ['set-cookie', ...Object.keys(decision.headers)]) headers.delete(name);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }
}
