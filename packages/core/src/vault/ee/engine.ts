/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { isEEEnabled } from '../../auth/ee/index';
import type { StorageVaultGrant } from '../../storage/domains/vault/base';
import { bind } from './binding';
import { SecretBox } from './secret-box';
import { HmacGrantSigner, mintSessionToken, verifySessionToken } from './token';
import type {
  VaultSession,
  VaultBindingOptions,
  VaultBroker,
  VaultOptions,
  VaultAuthority,
  VaultAuditRecord,
  VaultSubject,
  VaultDecision,
  VaultGrant,
  GrantSigner,
  ResolvedCredential,
  VaultClient,
  VaultClientPrincipal,
} from './index';
function hostMatches(pattern: string, host: string) {
  const p = pattern.toLowerCase();
  return p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p;
}
function requireLicense() {
  if (!isEEEnabled()) throw new Error('Vault requires a Mastra Enterprise License in production');
}
const VAULT_TOKEN_HEADER = 'x-mastra-vault-token';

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
/** Deadline for one in-process client request, checked again just before dispatch. */
const CLIENT_REQUEST_TTL_MS = 300_000;
/** Largest request body the proxy will buffer or forward. Larger bodies return HTTP 413. */
export const DEFAULT_VAULT_MAX_BODY_BYTES = 1_048_576;

/** Shared by `Vault.fetch` and the proxy route. Invalid lengths count as over the limit; a missing header does not. */
function contentLengthExceeds(header: string | null, maxBytes: number): boolean {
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

// PostgreSQL JSONB may reorder nested keys. Sign a stable, domain-separated representation.
function authorityBytes(kind: 'grant' | 'session' | 'binding', record: object) {
  const json = JSON.stringify(record, (key, value) => {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return value;
    return Object.fromEntries(
      Object.keys(value)
        .sort()
        .filter(k => value !== record || (k !== 'keyId' && k !== 'mac'))
        .map(k => [k, value[k]]),
    );
  });
  return new TextEncoder().encode(`mastra-vault:${kind}:v1:${json}`);
}
function validateParams(value: unknown, ancestors = new Set<object>()) {
  if (value === null || typeof value === 'string' || typeof value === 'boolean' || Number.isFinite(value)) return;
  if (
    typeof value !== 'object' ||
    ancestors.has(value) ||
    (Array.isArray(value)
      ? Object.keys(value).length !== value.length
      : Object.getPrototypeOf(value) !== Object.prototype)
  )
    throw new TypeError('Expected JSON credential parameters');
  ancestors.add(value);
  for (const item of Object.values(value)) validateParams(item, ancestors);
  ancestors.delete(value);
}
function publicGrant(row: StorageVaultGrant): VaultGrant {
  const { id, orgId, projectId, environmentId, label, hosts, credential, createdAt, revokedAt } = row;
  return {
    id,
    orgId,
    projectId,
    environmentId,
    label,
    hosts,
    credential,
    createdAt,
    revokedAt,
    owner: { kind: row.ownerKind, id: row.ownerId },
  };
}
export class Vault implements VaultBroker {
  readonly #opts: VaultOptions;
  readonly #signer: GrantSigner;
  readonly #box?: SecretBox;
  readonly #cache = new Map<string, ResolvedCredential>();
  readonly #pending = new Map<string, symbol>();
  constructor(opts: VaultOptions) {
    requireLicense();
    if (opts.maxBodyBytes !== undefined && (!Number.isSafeInteger(opts.maxBodyBytes) || opts.maxBodyBytes < 0))
      throw new Error('Invalid maxBodyBytes');
    this.#opts = { ...opts, allowedHosts: opts.allowedHosts?.slice(), sources: opts.sources?.slice() };
    const key = opts.encryptionKey ?? globalThis.process?.env?.MASTRA_VAULT_ENCRYPTION_KEY;
    if (key) this.#box = new SecretBox(key);
    if (opts.signer) this.#signer = opts.signer;
    else {
      const secret = globalThis.process?.env?.MASTRA_VAULT_KEY;
      if (!secret) throw new Error('Vault requires a signer or MASTRA_VAULT_KEY');
      this.#signer = new HmacGrantSigner([{ id: 'default', secret }]);
    }
  }
  async #sign(kind: 'grant' | 'session' | 'binding', record: object) {
    const { keyId, mac } = await this.#signer.sign(authorityBytes(kind, record));
    return { keyId, mac: btoa(String.fromCharCode(...mac)) };
  }
  async #valid(kind: 'grant' | 'session' | 'binding', record: VaultAuthority) {
    try {
      return await this.#signer.verify(
        record.keyId,
        authorityBytes(kind, record),
        Uint8Array.from(atob(record.mac), c => c.charCodeAt(0)),
      );
    } catch {
      return false;
    }
  }
  async #activeGrants(input: Parameters<VaultBroker['grants']['list']>[0], owner?: VaultSubject) {
    const { orgId, projectId, environmentId, userId } = input;
    const rows = await this.#opts.storage.listActiveGrants({
      orgId,
      projectId,
      environmentId,
      ownerKind: owner?.kind ?? 'user',
      ownerId: owner?.id ?? userId,
    });
    for (const row of rows)
      if (
        row.revokedAt ||
        row.orgId !== orgId ||
        row.projectId !== projectId ||
        row.environmentId !== environmentId ||
        row.ownerKind !== (owner?.kind ?? 'user') ||
        row.ownerId !== (owner?.id ?? userId) ||
        !(await this.#valid('grant', row))
      )
        throw new Error('Invalid Vault grant');
    return rows;
  }
  readonly grants = this.#grants();
  #grants(owner?: VaultSubject): VaultBroker['grants'] {
    return {
      create: async input => {
        requireLicense();
        const { orgId, projectId, environmentId, userId, label, hosts, credential } = structuredClone(input);
        const id = crypto.randomUUID();
        if (credential.type === 'static' && !this.#box)
          throw new Error('Static Vault grants require an encryption key');
        if (credential.type === 'static')
          new Headers([[credential.header ?? 'authorization', (credential.prefix ?? '') + credential.secret]]);
        else if (credential.params !== undefined) {
          if (!credential.params || Array.isArray(credential.params) || typeof credential.params !== 'object')
            throw new TypeError('Expected JSON credential parameters');
          validateParams(credential.params);
        }
        const row: Omit<StorageVaultGrant, keyof VaultAuthority> = {
          id,
          orgId,
          projectId,
          environmentId,
          ownerKind: owner?.kind ?? 'user',
          ownerId: owner?.id ?? userId,
          label,
          hosts,
          createdAt: new Date(),
          credential:
            credential.type === 'static'
              ? { type: 'static', header: credential.header ?? 'authorization', prefix: credential.prefix }
              : { type: 'source', source: credential.source, params: credential.params ?? {} },
          secretCiphertext: credential.type === 'static' ? await this.#box!.seal(credential.secret, id) : undefined,
        };
        const signed = { ...row, ...(await this.#sign('grant', row)) };
        await this.#opts.storage.insertGrant(signed);
        return publicGrant(signed);
      },
      list: async input => (await this.#activeGrants(input, owner)).map(publicGrant),
      revoke: async input => {
        const row = (await this.#activeGrants(input, owner)).find(r => r.id === input.grantId);
        if (!row) return false;
        const revokedAt = new Date();
        const { id, orgId, projectId, environmentId, ownerKind, ownerId } = row;
        return this.#opts.storage.revokeGrant({
          id,
          orgId,
          projectId,
          environmentId,
          ownerKind,
          ownerId,
          revokedAt,
          expectedMac: row.mac,
          ...(await this.#sign('grant', { ...row, revokedAt })),
        });
      },
    };
  }
  async #binding(id: string, raw: string) {
    const row = JSON.parse(raw);
    if (row?.id !== id || !(await this.#valid('binding', row))) throw new Error('Invalid Vault binding');
    return row.value as string;
  }
  bind(options: VaultBindingOptions) {
    return this.#bind(options);
  }
  getBinding(options: VaultBindingOptions & { bindingId: string }) {
    if (!options.bindingId) throw new Error('Missing binding ID');
    return this.#bind(options, options.bindingId);
  }
  /**
   * Trusted brokers only; never expose to sandbox or tool code. Reissues a token for the binding's current
   * session without extending the lease or fencing other replicas, so a leaked token stays valid until the
   * lease expires. Revoke the binding to invalidate every token. Returns `null` after expiry.
   */
  async recoverBindingToken(options: VaultBindingOptions & { bindingId: string }): Promise<string | null> {
    const { id } = await this.getBinding(options);
    const raw = await this.#opts.storage.getBinding({ id });
    if (!raw) throw new Error('Vault binding unavailable');
    const { sessionId } = JSON.parse(await this.#binding(id, raw));
    if (!sessionId) throw new Error('Vault binding revoked');
    const session = await this.#opts.storage.getSession({ sessionId });
    if (
      !session ||
      session.sessionId !== sessionId ||
      session.bindingId !== id ||
      !session.active ||
      !(await this.#valid('session', session))
    )
      throw new Error('Invalid Vault session');
    if (session.expiresAt.getTime() <= Date.now()) return null;
    return this.mintToken({ sessionId });
  }
  async #bind(options: VaultBindingOptions, bindingId?: string) {
    requireLicense();
    if (!this.#opts.onAudit) throw new Error('Vault bindings require onAudit');
    return bind(
      this,
      {
        grants: owner => this.#grants(owner),
        decode: (id, raw) => this.#binding(id, raw),
        read: input => this.#opts.storage.getBinding(input),
        write: async ({ id, expected, value }) => {
          const row = { id, value };
          return this.#opts.storage.compareAndSetBinding({
            id,
            expected,
            value: JSON.stringify({ ...row, ...(await this.#sign('binding', row)) }),
          });
        },
      },
      options,
      VAULT_TOKEN_HEADER,
      bindingId,
    );
  }
  async startSession(input: Parameters<VaultBroker['startSession']>[0]) {
    requireLicense();
    const { sessionId = crypto.randomUUID(), ttlMs = 300000, ...fields } = structuredClone(input);
    const expiresAt = new Date(Date.now() + ttlMs);
    if (!sessionId || !Number.isSafeInteger(ttlMs) || ttlMs <= 0 || !Number.isFinite(expiresAt.getTime()))
      throw new Error('Invalid Vault session');
    const row = { ...fields, sessionId, active: true, expiresAt };
    const token = await this.mintToken({ sessionId });
    if (
      !(await this.#opts.storage.compareAndSetSession({
        session: { ...row, ...(await this.#sign('session', row)) },
        expectedMac: null,
      }))
    )
      throw new Error('Vault session ID unavailable');
    return token;
  }
  async endSession({ sessionId, reason }: { sessionId: string; reason?: string }) {
    const session = await this.#opts.storage.getSession({ sessionId });
    if (!session || !session.active) return;
    if (session.sessionId !== sessionId || !(await this.#valid('session', session)))
      throw new Error('Invalid Vault session');
    const row = { ...session, active: false, inactiveReason: reason };
    if (
      !(await this.#opts.storage.compareAndSetSession({
        session: { ...row, ...(await this.#sign('session', row)) },
        expectedMac: session.mac,
      }))
    )
      throw new Error('Vault session changed');
    for (const key of this.#cache.keys()) if (key.endsWith(`:${sessionId}`)) this.#cache.delete(key);
  }

  /** Token for an existing session. Carries only the session id. */
  mintToken({ sessionId }: { sessionId: string }): Promise<string> {
    return mintSessionToken(sessionId, this.#signer, this.#opts.tokenClaim);
  }
  check(input: Parameters<VaultBroker['check']>[0]) {
    return this.#check({ token: input.token }, input, false);
  }

  /**
   * Trusted server code only. Returns a fetch-only client for `principal` that authorizes each request
   * against live grants without persisting a session. The caller must derive `principal` from
   * authenticated server state; anyone who can choose it can use that principal's grants.
   */
  /** @internal Used by Mastra to build `ctx.vault`. */
  get toolPrincipal() {
    return this.#opts.tools?.principal;
  }

  client(principal: VaultClientPrincipal): VaultClient {
    requireLicense();
    if (!this.#opts.onAudit) throw new Error('Vault clients require onAudit');
    const { orgId, userId, agentId } = principal;
    if (!orgId || !(userId || agentId)) throw new Error('Vault client requires an organization and user or agent');
    const { projectId, environmentId } = this.#opts.tools ?? {};
    const owner = { orgId, userId, agentId, projectId, environmentId };
    return {
      fetch: (input, init) => {
        const session: VaultSession = {
          sessionId: `client:${crypto.randomUUID()}`,
          orgId: owner.orgId,
          ...(owner.projectId !== undefined && { projectId: owner.projectId }),
          ...(owner.environmentId !== undefined && { environmentId: owner.environmentId }),
          principal: owner.userId ? { userId: owner.userId, agentId: owner.agentId } : { agentId: owner.agentId! },
          target: { type: 'server', serverId: this.#opts.serverId ?? 'mastra' },
          active: true,
          expiresAt: new Date(Date.now() + CLIENT_REQUEST_TTL_MS),
          keyId: '',
          mac: '',
        };
        return this.#fetch({ session }, new Request(input, init));
      },
    };
  }

  async #check(
    auth: { token: string | null | undefined } | { session: VaultSession },
    {
      request,
      forceRefresh = false,
    }: {
      request: { method: string; url: URL };
      forceRefresh?: boolean;
    },
    policyOnly: boolean,
  ): Promise<VaultDecision> {
    let sessionId: string;
    let trusted: VaultSession | undefined;
    if ('session' in auth) {
      trusted = auth.session;
      sessionId = trusted.sessionId;
    } else {
      const { token } = auth;
      if (!token) return { ok: false, status: 401, rejection: 'missing_token' };
      requireLicense();
      const verified = await verifySessionToken(token, this.#signer, this.#opts.tokenClaim);
      if (!verified.ok) return { ok: false, status: 401, rejection: verified.reason };
      sessionId = verified.sessionId;
    }
    const deny = (status: 401 | 403 | 502, rejection: Exclude<VaultDecision, { ok: true }>['rejection']) =>
      ({ ok: false, status, rejection, sessionId }) as const;

    const url = new URL(request.url);
    const schemeOk = url.protocol === 'https:' || (this.#opts.allowInsecureHttp && url.protocol === 'http:');
    const listed = !this.#opts.allowedHosts || this.#opts.allowedHosts.some(p => hostMatches(p, url.hostname));
    // Same rule as the remote client: attach a credential only on the scheme's default port.
    // `URL.port` is empty for https:443 and http:80, including when that port is written explicitly.
    // Reject before session or grant lookup so a hostname grant cannot cover another port.
    if (!schemeOk || url.port !== '' || !listed || url.username || url.password) return deny(403, 'host_not_allowed');

    const session = trusted ?? (await this.#opts.storage.getSession({ sessionId }));
    if (!session) return deny(401, 'not_found');

    if (
      session.sessionId !== sessionId ||
      (!trusted && !(await this.#valid('session', session))) ||
      !(session.expiresAt.getTime() > Date.now())
    )
      return deny(401, 'inactive');
    if (trusted && trusted.bindingId !== undefined) return deny(401, 'inactive');
    if (!session.active) return { ...deny(401, 'inactive'), detail: session.inactiveReason };
    const { orgId, projectId, environmentId, principal, target, bindingId } = session;
    const scope = { orgId, projectId, environmentId };
    let revisions: Record<string, string> | undefined;
    const owners: VaultSubject[] = [];
    if (bindingId !== undefined) {
      const raw = await this.#opts.storage.getBinding({ id: bindingId });
      let record;
      try {
        record = raw && JSON.parse(await this.#binding(bindingId, raw));
      } catch {
        return deny(401, 'inactive');
      }
      if (record?.sessionId !== sessionId) return deny(401, 'inactive');
      revisions = record.revisions;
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
        principal: structuredClone(principal),
        target: structuredClone(target),
        bindingId,
        request: { method: request.method, url: new URL(url) },
      });
      if (!result.ok || result.grant.credential.type !== 'source') return deny(403, 'policy_denied');
      grant = structuredClone(result.grant);
    } else {
      const rows = await this.#opts.storage.listActiveGrantsForOwners({ ...scope, owners });
      const match = rows.find(row => row.hosts.some(h => hostMatches(h, url.hostname)));
      if (!match || !(await this.#valid('grant', match))) return deny(403, 'no_credential');
      grant = publicGrant(match);
      secret = match.secretCiphertext;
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
    if (policyOnly) return { ok: true, session, grant, headers: {} };
    if (grant.credential.type === 'static') {
      if (!secret || !this.#box) return deny(403, 'no_credential');
      secret = await this.#box.open(secret, grant.id);
      const { header, prefix = '' } = grant.credential;
      return { ok: true, session, grant, headers: { [header]: `${prefix}${secret}` } };
    }

    const credential = grant.credential;
    const source = this.#opts.sources?.find(s => s.id === credential.source);
    if (!source) return deny(502, 'source_failed');
    const cacheKey = JSON.stringify([grant.id, credential, url.hostname, revisions?.[grant.id]]) + ':' + sessionId;
    const cached = this.#cache.get(cacheKey);
    if (!forceRefresh && cached?.expiresAt && cached.expiresAt.getTime() - REFRESH_MARGIN_MS > Date.now()) {
      return { ok: true, session, grant, headers: { ...cached.headers } };
    }
    const marker = Symbol();
    this.#pending.set(cacheKey, marker);
    if (forceRefresh) this.#cache.delete(cacheKey);
    try {
      const resolved = await source.resolve({
        grant: structuredClone(grant),
        session: structuredClone(session),
        request: { method: request.method, url },
        forceRefresh,
      });
      if (this.#pending.get(cacheKey) !== marker) return { ok: true, session, grant, headers: resolved.headers };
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
    } finally {
      if (this.#pending.get(cacheKey) === marker) this.#pending.delete(cacheKey);
    }
  }

  /** Forward `request` upstream with the session's credential attached. */
  fetch({ token, request }: { token: string | null | undefined; request: Request }): Promise<Response> {
    return this.#fetch({ token }, request);
  }

  async #fetch(
    auth: { token: string | null | undefined } | { session: VaultSession },
    request: Request,
  ): Promise<Response> {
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

    const authorize = async (policyOnly: boolean, forceRefresh = false) => {
      try {
        return await this.#check(auth, { request: target, forceRefresh }, policyOnly);
      } catch {
        return { ok: false, status: 502, rejection: 'source_failed', sessionId: undefined } as const;
      }
    };
    let decision = await authorize(true);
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
    const send = (headers: Record<string, string>, deadline: number) => {
      const out = new Headers(request.headers);
      stripTransportHeaders(out);
      out.delete('host');
      for (const [k, v] of Object.entries(headers)) out.set(k, v);
      out.delete('content-length');
      // Negotiate only codings decoded by fetch across supported runtimes.
      out.set('accept-encoding', 'gzip, deflate, br');
      const init: RequestInit = {
        signal: request.signal,
        method: request.method,
        headers: out,
        body,
        redirect: 'manual',
      };
      if (!(deadline > Date.now())) return undefined;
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
      if (this.#opts.onAudit || bindingId !== undefined) {
        if (bindingId !== undefined && !this.#opts.onAudit) throw new Error('Vault bindings require onAudit');
        fields.bindingId = bindingId;
        fields.target = session.target.type;
        await audit(200, { ...fields, phase: 'forward' });
        fields.phase = 'result';
      }
      const latest = await authorize(false, refreshed);
      if (!latest.ok || latest.session.sessionId !== session.sessionId || latest.grant.id !== grant.id) {
        const status = latest.ok ? 403 : latest.status;
        await audit(status, fields);
        return Response.json({ error: 'Vault authorization unavailable' }, { status });
      }
      decision = latest;
      approved = latest;
      let response: Response;
      try {
        const sent = send(approved.headers, approved.session.expiresAt.getTime());
        if (!sent) {
          await audit(401, { ...fields, rejection: 'inactive' });
          return Response.json({ error: 'Vault session expired' }, { status: 401 });
        }
        response = await sent;
        dispatched = true;
      } catch (error) {
        if (isBodyTooLarge(error)) {
          await audit(413, fields);
          return Response.json({ error: 'Request body too large' }, { status: 413 });
        }
        await audit(502, fields);
        throw error;
      }
      try {
        await audit(response.status, fields);
      } catch (error) {
        await response.body?.cancel().catch(() => {});
        throw error;
      }
      return response;
    };
    let dispatched = false;
    let upstream = await forward(decision);
    if (dispatched && upstream.status === 401 && decision.grant.credential.type === 'source') {
      const retry = await authorize(true);
      if (retry.ok && retry.grant.id === decision.grant.id && retry.session.sessionId === decision.session.sessionId) {
        await upstream.body?.cancel();
        decision = retry;
        upstream = await forward(retry, true);
      }
    }
    const headers = new Headers(upstream.headers);
    stripTransportHeaders(headers);
    // An unknown coding causes fetch to pass the entire encoded body through.
    const codings = headers.get('content-encoding')?.toLowerCase().split(',');
    if (upstream.body && codings?.every(coding => ['gzip', 'x-gzip', 'deflate', 'br'].includes(coding.trim()))) {
      headers.delete('content-encoding');
      headers.delete('content-length');
    }
    for (const name of ['set-cookie', ...Object.keys(decision.headers)]) headers.delete(name);
    return new Response(upstream.body, { status: upstream.status, statusText: upstream.statusText, headers });
  }
}
