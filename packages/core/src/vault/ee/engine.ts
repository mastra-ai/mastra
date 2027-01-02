/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { isEEEnabled } from '../../auth/ee/index';
import type { StorageVaultGrant } from '../../storage/domains/vault/base';
import { getRequestUser } from '../../utils/dynamic-argument';
import { bind } from './binding';
import type { VaultEncryption } from './encryption';
import { assertPrincipal } from './principal';
import { createRedactor } from './redact';
import { findReferences } from './references';
import { createVaultRequests } from './requests';
import type { VaultRequests } from './requests';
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
  VaultGrantLink,
  VaultPrincipal,
  VaultScope,
  VaultCaller,
  VaultCallerInput,
  VaultToolContext,
  VaultToolSession,
  GrantSigner,
  ResolvedCredential,
} from './index';
function hostMatches(pattern: string, host: string) {
  const p = pattern.toLowerCase();
  return p.startsWith('*.') ? host.endsWith(p.slice(1)) && host.length > p.length - 1 : host === p;
}
/** True when every host matched by `inner` is also matched by `outer`. */
function hostCovers(outer: string, inner: string) {
  const o = outer.toLowerCase();
  const i = inner.toLowerCase();
  if (!i.startsWith('*.')) return hostMatches(o, i);
  return o === i || (o.startsWith('*.') && hostMatches(o, i.slice(2)));
}
/** Thrown by `ctx.vault.fetch` when the tool call has no Vault caller. */
export class VaultUnavailableError extends Error {
  constructor() {
    super('Vault is unavailable for this tool call: no authenticated user or agent');
    this.name = 'VaultUnavailableError';
  }
}
/** `values` fills references and `secrets` is scrubbed from responses. Only `#fetch` sees them; `check()` never returns them. */
type InternalDecision = VaultDecision & { values?: Record<string, string>; secrets?: string[] };
const TOOL_SESSION_TTL_MS = 5 * 60_000;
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
/** Longest a resolved source credential is reused before the source is asked again. */
const MAX_CACHE_MS = 60_000;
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
type GrantAccess = Pick<
  StorageVaultGrant,
  'ownerKind' | 'ownerId' | 'delegateAgentId' | 'approvedAgentIds' | 'expiresAt'
>;
const expired = ({ expiresAt }: { expiresAt?: Date }) => expiresAt !== undefined && !(expiresAt.getTime() > Date.now());
/**
 * A user-owned grant reaches an agent only when that agent is its delegate; an environment-owned grant only
 * when the agent is approved.
 */
function usableBy(grant: GrantAccess, principal: VaultPrincipal) {
  if (expired(grant)) return false;
  if (grant.ownerKind === 'agent') return grant.ownerId === principal.agentId;
  if (grant.ownerKind === 'workload') return grant.ownerId === principal.workloadId;
  // Scope equality is checked by the caller; the environment ID is the scope's.
  if (grant.ownerKind === 'environment')
    return principal.agentId !== undefined && !!grant.approvedAgentIds?.includes(principal.agentId);
  if (grant.ownerKind !== 'user' || grant.ownerId !== principal.userId) return false;
  // The owner alone uses only undelegated grants; an agent uses only grants delegated to it. One match either way.
  return grant.delegateAgentId === principal.agentId;
}
/** Owners whose grants `principal` may reach, in precedence order: own grants before environment defaults. */
function ownersFor(scope: VaultScope, principal: VaultPrincipal): VaultSubject[] {
  if (principal.workloadId) return [{ kind: 'workload', id: principal.workloadId }];
  const owners: VaultSubject[] = [];
  if (principal.agentId) owners.push({ kind: 'agent', id: principal.agentId });
  if (principal.userId) owners.push({ kind: 'user', id: principal.userId });
  if (principal.agentId && scope.environmentId) owners.push({ kind: 'environment', id: scope.environmentId });
  return owners;
}
/** Strictly wider scopes than `scope`, most specific first: its project, then its org. */
function scopesAbove({ orgId, projectId, environmentId }: VaultScope): VaultScope[] {
  if (projectId === undefined && environmentId === undefined) return [];
  return [...(projectId !== undefined && environmentId !== undefined ? [{ orgId, projectId }] : []), { orgId }];
}
function ownerOf(input: {
  userId?: string;
  agentId?: string;
  workloadId?: string;
  environmentId?: string;
  environmentOwned?: boolean;
}): VaultSubject {
  if ([input.userId, input.agentId, input.workloadId, input.environmentOwned].filter(v => v !== undefined).length > 1)
    throw new TypeError('A Vault grant has one owner');
  if (input.environmentOwned !== undefined) {
    if (input.environmentOwned !== true || !input.environmentId)
      throw new TypeError('An environment-owned Vault grant needs an environmentId');
    return { kind: 'environment', id: input.environmentId };
  }
  if (input.userId) return { kind: 'user', id: input.userId };
  if (input.agentId) return { kind: 'agent', id: input.agentId };
  if (input.workloadId) return { kind: 'workload', id: input.workloadId };
  throw new TypeError('A Vault grant needs a userId, agentId or workloadId owner');
}
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
const MAX_FIELDS = 10;
const MAX_FIELD_LENGTH = 8192;
const PLACEHOLDER = /\{\{([A-Za-z][A-Za-z0-9_]*)\}\}/g;

/** Validates field-secret input without ever echoing a value in an error. */
function parseFieldValues(credential: {
  values: Record<string, string>;
  header?: string;
  format?: string;
}): Record<string, string> {
  const { values, header, format } = credential;
  if (!values || typeof values !== 'object' || Array.isArray(values))
    throw new TypeError('Field Vault grants require a values object');
  const names = Object.keys(values);
  if (names.length === 0 || names.length > MAX_FIELDS)
    throw new TypeError(`Field Vault grants need 1 to ${MAX_FIELDS} fields`);
  for (const name of names) {
    if (!FIELD_NAME.test(name)) throw new TypeError(`Invalid Vault field name: ${name}`);
    const v = values[name];
    if (typeof v !== 'string' || !v || v.length > MAX_FIELD_LENGTH)
      throw new TypeError(`Vault field ${name} must be a non-empty string up to ${MAX_FIELD_LENGTH} characters`);
  }
  if ((header === undefined) !== (format === undefined))
    throw new TypeError('Field Vault grants need both header and format, or neither');
  if (format !== undefined) {
    if (typeof format !== 'string' || typeof header !== 'string' || !header)
      throw new TypeError('Field Vault grant header and format must be strings');
    const used = [...format.matchAll(PLACEHOLDER)].map(m => m[1]!);
    if (used.length === 0) throw new TypeError('Field Vault grant format must use at least one {{field}}');
    const unknown = used.filter(n => !names.includes(n));
    if (unknown.length) throw new TypeError(`Field Vault grant format uses unknown fields: ${unknown.join(', ')}`);
    // Header names and values are checked by Headers; a thrown message never includes the filled value.
    try {
      new Headers([[header, fillFormat(format, values)]]);
    } catch {
      throw new TypeError('Field Vault grant header is not a valid HTTP header');
    }
  }
  return { ...values };
}

function fillFormat(format: string, values: Record<string, string>): string {
  return format.replace(PLACEHOLDER, (_, name: string) => values[name] ?? '');
}

function publicGrant(row: StorageVaultGrant): VaultGrant {
  const { id, orgId, projectId, environmentId, label, hosts, credential, createdAt, revokedAt } = row;
  const { delegateAgentId, approvedAgentIds, expiresAt } = row;
  return {
    id,
    delegateAgentId,
    ...(approvedAgentIds !== undefined && { approvedAgentIds }),
    ...(expiresAt !== undefined && { expiresAt }),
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
  readonly #box: VaultEncryption;
  #verified?: Promise<void>;
  readonly #cache = new Map<string, ResolvedCredential & { until: number }>();
  readonly #pending = new Map<string, symbol>();
  constructor(opts: VaultOptions) {
    requireLicense();
    if ('authorization' in opts)
      throw new TypeError('Vault no longer takes an authorization option; create grants with vault.grants.create()');
    if (opts.maxBodyBytes !== undefined && (!Number.isSafeInteger(opts.maxBodyBytes) || opts.maxBodyBytes < 0))
      throw new Error('Invalid maxBodyBytes');
    this.#opts = { ...opts, allowedHosts: opts.allowedHosts?.slice(), sources: opts.sources?.slice() };
    if (!opts.encryption) throw new Error('Vault requires an encryption provider');
    this.#box = opts.encryption;
    if (opts.signer) this.#signer = opts.signer;
    else {
      const secret = globalThis.process?.env?.MASTRA_VAULT_KEY;
      if (!secret) throw new Error('Vault requires a signer or MASTRA_VAULT_KEY');
      this.#signer = new HmacGrantSigner([{ id: 'default', secret }]);
    }
  }
  #verify() {
    this.#verified ??= this.#box.verify().catch(err => {
      this.#verified = undefined;
      throw err;
    });
    return this.#verified;
  }

  async #sealSecret(secret: string, grantId: string) {
    await this.#verify();
    return this.#box.seal(secret, grantId);
  }

  async #openSecret(sealed: string, grantId: string) {
    await this.#verify();
    return this.#box.open(sealed, grantId);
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
  async #activeGrants(
    input: {
      orgId: string;
      projectId?: string;
      environmentId?: string;
      userId?: string;
      agentId?: string;
      workloadId?: string;
      environmentOwned?: boolean;
    },
    bound?: VaultSubject,
  ) {
    const { orgId, projectId, environmentId } = input;
    const owner = bound ?? ownerOf(input);
    const rows = await this.#opts.storage.listActiveGrants({
      orgId,
      projectId,
      environmentId,
      ownerKind: owner.kind,
      ownerId: owner.id,
    });
    for (const row of rows)
      if (
        row.revokedAt ||
        row.orgId !== orgId ||
        row.projectId !== projectId ||
        row.environmentId !== environmentId ||
        row.ownerKind !== owner.kind ||
        row.ownerId !== owner.id ||
        !(await this.#valid('grant', row))
      )
        throw new Error('Invalid Vault grant');
    return rows;
  }
  /** The active, signed grant (at the binding's scope, a user's wider scope, or an agent's project scope) `grantId` that `principal` may use, or `undefined`. */
  async #parent(scope: VaultScope, principal: VaultPrincipal, grantId: string) {
    let row = (
      await this.#opts.storage.listActiveGrantsForOwners({ ...scope, owners: ownersFor(scope, principal) })
    ).find(r => r.id === grantId);
    let at: VaultScope = scope;
    // A user grant scoped to the org or the binding's project covers the binding too; an agent grant
    // only reaches across environments of its own project, never across the org.
    if (!row)
      for (const wider of scopesAbove(scope)) {
        const widerOwners: VaultSubject[] = [
          ...(principal.agentId && wider.projectId !== undefined
            ? [{ kind: 'agent' as const, id: principal.agentId }]
            : []),
          ...(principal.userId ? [{ kind: 'user' as const, id: principal.userId }] : []),
        ];
        if (!widerOwners.length) continue;
        row = (await this.#opts.storage.listActiveGrantsForOwners({ ...wider, owners: widerOwners })).find(
          r => r.id === grantId,
        );
        if (row) {
          at = wider;
          break;
        }
      }
    if (
      !row ||
      row.revokedAt ||
      row.orgId !== at.orgId ||
      row.projectId !== at.projectId ||
      row.environmentId !== at.environmentId ||
      (at !== scope &&
        row.ownerKind !== 'user' &&
        !(row.ownerKind === 'agent' && at.projectId !== undefined && at.projectId === scope.projectId)) ||
      !usableBy(row, principal) ||
      !(await this.#valid('grant', row))
    )
      return undefined;
    return row;
  }
  readonly grants = this.#grants();

  /** Asks a signed-in user for a credential; the submitted values become a grant delegated to the agent. */
  readonly requests: VaultRequests = createVaultRequests({
    signer: {
      sign: data => this.#signer.sign(data),
      verify: (keyId, data, mac) => this.#signer.verify(keyId, data, mac),
    },
    caller: input => this.caller(input),
    createGrant: ({ id, values, header, format, ...input }) =>
      this.#grants(undefined, undefined, id).create({
        ...input,
        credential: { type: 'fields', values, header, format },
      }),
    listGrants: input => this.grants.list(input),
  });

  /** Resolves who a tool call acts as. `null` means the call gets no Vault access. */
  async caller(input: VaultCallerInput): Promise<VaultCaller | null> {
    if (this.#opts.scope) return (await this.#opts.scope(input)) ?? null;
    // Only the auth middleware can write this reserved key; a request body's `user` is ignored.
    const id = getRequestUser(input.requestContext)?.id;
    const userId = id?.trim() ? id : undefined;
    const agentId = input.agentId || undefined;
    const orgId = this.#opts.orgId ?? 'default';
    if (userId) return { orgId, principal: agentId ? { userId, agentId } : { userId } };
    if (agentId) return { orgId, principal: { agentId } };
    return null;
  }
  /**
   * Vault access for one tool call. The session opens on the first `fetch` and ends on `close()`.
   * Tool code only ever sees the upstream `Response`, never the credential.
   */
  client(input: VaultCallerInput & { runId?: string }): VaultToolSession {
    let opened: Promise<{ token: string; sessionId: string } | null> | undefined;
    let closed = false;
    const context: VaultToolContext = {
      ...(input.toolName && { toolName: input.toolName }),
      ...(input.agentId && { agentId: input.agentId }),
      ...(input.runId && { runId: input.runId }),
    };
    const open = async () => {
      const caller = await this.caller(input);
      if (!caller) return null;
      const sessionId = crypto.randomUUID();
      const { principal, ...scope } = caller;
      const token = await this.startSession({
        ...scope,
        sessionId,
        principal,
        target: { type: 'server', serverId: this.#opts.serverId ?? 'mastra' },
        ttlMs: TOOL_SESSION_TTL_MS,
        ...(Object.keys(context).length && { metadata: { ...context } }),
      });
      return { token, sessionId };
    };
    return {
      client: {
        fetch: async (resource, init) => {
          if (closed) throw new Error('Vault session for this tool call has ended');
          const session = await (opened ??= open());
          if (!session) throw new VaultUnavailableError();
          return this.#fetch(session.token, new Request(resource, init), context);
        },
      },
      close: async () => {
        closed = true;
        const session = await opened?.catch(() => null);
        if (session) await this.endSession({ sessionId: session.sessionId, reason: 'tool_call_finished' });
      },
    };
  }
  /** `requestId` becomes the grant ID, and the grant replaces the same user and agent's earlier `fields` grants whose hosts it fully covers. */
  #grants(bound?: VaultSubject, principal?: VaultPrincipal, requestId?: string): VaultBroker['grants'] {
    return {
      create: async input => {
        requireLicense();
        const {
          orgId,
          projectId,
          environmentId,
          label,
          hosts,
          credential,
          delegateAgentId,
          approvedAgentIds,
          expiresAt,
        } = structuredClone(input);
        const owner = bound ?? ownerOf(input);
        const limited = approvedAgentIds !== undefined || expiresAt !== undefined;
        if (limited && owner.kind !== 'environment')
          throw new TypeError('Only environment-owned Vault grants take approvedAgentIds or expiresAt');
        if (
          approvedAgentIds !== undefined &&
          (!Array.isArray(approvedAgentIds) || !approvedAgentIds.every(a => typeof a === 'string' && a))
        )
          throw new TypeError('Vault grant approvedAgentIds must be an array of non-empty strings');
        if (expiresAt !== undefined && (!(expiresAt instanceof Date) || !(expiresAt.getTime() > Date.now())))
          throw new TypeError('Vault grant expiresAt must be a future Date');
        if (delegateAgentId !== undefined) {
          if (owner.kind !== 'user') throw new TypeError('Only user-owned Vault grants take a delegate agent');
          if (typeof delegateAgentId !== 'string' || !delegateAgentId)
            throw new TypeError('Vault grant delegateAgentId must be a non-empty string');
        }
        const id = requestId ?? crypto.randomUUID();
        let secret =
          credential.type === 'parent'
            ? undefined
            : credential.type === 'fields'
              ? JSON.stringify(parseFieldValues(credential))
              : credential.secret;
        if (secret !== undefined && typeof secret !== 'string')
          throw new TypeError('Vault grant secret must be a string');
        if (credential.type === 'static' && (typeof credential.secret !== 'string' || !credential.secret))
          throw new TypeError('Static Vault grants require a non-empty secret');
        const source =
          credential.type === 'source' ? this.#opts.sources?.find(s => s.id === credential.source) : undefined;
        if (credential.type === 'source' && !source)
          throw new Error(`Unknown Vault credential source: ${credential.source}`);
        let params: Record<string, unknown> | undefined;
        if (credential.type === 'static') {
          // The native error quotes the header value, which holds the secret.
          try {
            new Headers([[credential.header ?? 'authorization', (credential.prefix ?? '') + credential.secret]]);
          } catch {
            throw new TypeError('Static Vault grant header is not a valid HTTP header');
          }
        } else if (credential.type === 'source' && source) {
          if (credential.params !== undefined) {
            if (!credential.params || Array.isArray(credential.params) || typeof credential.params !== 'object')
              throw new TypeError('Expected JSON credential parameters');
            validateParams(credential.params);
          }
          params = await source.parseParams(credential.params);
          validateParams(params);
          secret = await source.parseSecret(secret);
        }
        let grantHosts: string[];
        if (credential.type === 'parent') {
          if (!principal) throw new TypeError('Only binding grants can borrow a parent grant');
          if (typeof credential.grantId !== 'string' || !credential.grantId)
            throw new TypeError('Vault parent grantId must be a non-empty string');
          const parent = await this.#parent({ orgId, projectId, environmentId }, principal, credential.grantId);
          if (!parent) throw new Error('Parent Vault grant is not usable by this binding');
          grantHosts = hosts ?? parent.hosts;
          if (!Array.isArray(grantHosts) || grantHosts.length === 0)
            throw new TypeError('Vault grant hosts must be a non-empty array');
          const outside = grantHosts.filter(h => !parent.hosts.some(s => hostCovers(s, h)));
          if (outside.length) throw new Error(`Hosts not allowed by parent grant: ${outside.join(', ')}`);
        } else if (credential.type === 'static' || credential.type === 'fields') {
          if (!Array.isArray(hosts) || hosts.length === 0) throw new TypeError('Static Vault grants require hosts');
          grantHosts = hosts;
        } else {
          if (!source || !params) throw new Error(`Unknown Vault credential source: ${credential.source}`);
          const sourceHosts = source.hostsFor(params);
          grantHosts = hosts ?? sourceHosts;
          if (!Array.isArray(grantHosts) || grantHosts.length === 0)
            throw new TypeError('Vault grant hosts must be a non-empty array');
          const outside = grantHosts.filter(h => !sourceHosts.some(s => hostCovers(s, h)));
          if (outside.length) throw new Error(`Hosts not allowed by source ${source.id}: ${outside.join(', ')}`);
          let ok: unknown = false;
          try {
            ok = await source.authorize({
              scope: { orgId, projectId, environmentId },
              owner: structuredClone(owner),
              params: structuredClone(params),
            });
          } catch {
            ok = false;
          }
          if (ok !== true) throw new Error(`Credential source ${source.id} refused the grant`);
        }
        // One live grant per owner, scope, delegate and host, so a request never has two credentials to choose from.
        const ownerKey = { orgId, projectId, environmentId, ownerKind: owner.kind, ownerId: owner.id };
        const clashes = (rows: StorageVaultGrant[]) =>
          rows.filter(
            g =>
              g.id !== id &&
              !g.revokedAt &&
              !expired(g) &&
              g.delegateAgentId === delegateAgentId &&
              g.hosts.some(a => grantHosts.some(b => hostCovers(a, b) || hostCovers(b, a))),
          );
        const existing = clashes(await this.#opts.storage.listActiveGrants(ownerKey));
        // Replacing a grant that reaches further would silently cut off its other hosts.
        const replaceable = (g: StorageVaultGrant) =>
          requestId !== undefined &&
          g.credential.type === 'fields' &&
          g.hosts.every(old => grantHosts.some(host => hostCovers(host, old)));
        const taken = existing.find(g => !replaceable(g));
        if (taken) throw new Error(`A Vault grant for these hosts already exists: ${taken.label}`);
        const row: Omit<StorageVaultGrant, keyof VaultAuthority> = {
          id,
          orgId,
          projectId,
          environmentId,
          ownerKind: owner.kind,
          ownerId: owner.id,
          label,
          hosts: grantHosts,
          ...(delegateAgentId !== undefined && { delegateAgentId }),
          ...(approvedAgentIds !== undefined && { approvedAgentIds }),
          ...(expiresAt !== undefined && { expiresAt }),
          // Always later than the grants it saw, so concurrent replacements agree on which one is newest.
          createdAt: new Date(Math.max(Date.now(), ...existing.map(g => g.createdAt.getTime() + 1))),
          credential:
            credential.type === 'static'
              ? { type: 'static', header: credential.header ?? 'authorization', prefix: credential.prefix }
              : credential.type === 'fields'
                ? {
                    type: 'fields',
                    fields: Object.keys(credential.values),
                    ...(credential.header && { header: credential.header, format: credential.format }),
                  }
                : credential.type === 'source'
                  ? { type: 'source', source: credential.source, params: params ?? {} }
                  : { type: 'parent', grantId: credential.grantId },
          secretCiphertext: secret === undefined ? undefined : await this.#sealSecret(secret, id),
        };
        const signed = { ...row, ...(await this.#sign('grant', row)) };
        await this.#opts.storage.insertGrant(signed);
        // A concurrent create can pass the check above too. Each create re-reads after inserting, so the later
        // read always sees the other row. The newest replacement wins; anyone else who sees a clash withdraws.
        const outranks = (g: StorageVaultGrant) =>
          g.createdAt.getTime() - row.createdAt.getTime() || (g.id > id ? 1 : -1);
        const withdraw = async () => {
          const revokedAt = new Date();
          await this.#opts.storage.revokeGrant({
            ...ownerKey,
            id,
            revokedAt,
            expectedMac: signed.mac,
            ...(await this.#sign('grant', { ...signed, revokedAt })),
          });
        };
        let replaced = false;
        try {
          const rows = await this.#opts.storage.listActiveGrants(ownerKey);
          const saved = rows.find(g => g.id === id);
          // An older storage adapter drops columns it does not know, which breaks the signature.
          if (limited && saved && !(await this.#valid('grant', saved)))
            throw new Error('Vault storage did not save the grant limits; upgrade the storage package');
          const live = clashes(rows);
          const raced = live.find(g => !replaceable(g) || outranks(g) > 0);
          if (raced) throw new Error(`A Vault grant for these hosts already exists: ${raced.label}`);
          // Last, once nothing else can refuse the new grant, so a failed replacement keeps the old one.
          for (const old of live) replaced = (await this.grants.revoke({ ...input, grantId: old.id })) || replaced;
        } catch (error) {
          // Once an old grant is gone the new one is the only credential for its hosts, so it stays. Any old grant
          // still live makes its own hosts ambiguous, which is refused until the next answer replaces both.
          if (!replaced) await withdraw();
          throw error;
        }
        return publicGrant(signed);
      },
      list: async input => (await this.#activeGrants(input, bound)).map(publicGrant),
      revoke: async input => {
        const row = (await this.#activeGrants(input, bound)).find(r => r.id === input.grantId);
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
      links: async ({ orgId, grantId }) => {
        requireLicense();
        if (!orgId || !grantId) throw new TypeError('Vault grant links need an orgId and grantId');
        const links: VaultGrantLink[] = [];
        for (const row of await this.#opts.storage.listActiveLinkedGrants({ orgId, parentGrantId: grantId })) {
          // Only bindings borrow parents; skip anything else and any row the broker did not sign.
          if ((row.ownerKind !== 'server' && row.ownerKind !== 'sandbox') || !(await this.#valid('grant', row)))
            continue;
          links.push({
            grantId: row.id,
            target: row.ownerKind,
            bindingId: row.ownerId,
            orgId: row.orgId,
            ...(row.projectId !== undefined && { projectId: row.projectId }),
            ...(row.environmentId !== undefined && { environmentId: row.environmentId }),
          });
        }
        return links;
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
        grants: (owner, principal) => this.#grants(owner, principal),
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
    assertPrincipal(fields.principal);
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
  async check(input: Parameters<VaultBroker['check']>[0]): Promise<VaultDecision> {
    const { values: _values, secrets: _secrets, ...decision } = await this.#check(input, false);
    // Callers may hold on to these headers, so never report them as outliving their grant.
    if (
      decision.ok &&
      decision.grant.expiresAt &&
      !(decision.expiresAt && decision.expiresAt < decision.grant.expiresAt)
    )
      return { ...decision, expiresAt: new Date(decision.grant.expiresAt) };
    return decision;
  }
  async #check(
    {
      token,
      request,
      forceRefresh = false,
    }: {
      token: string | null | undefined;
      request: { method: string; url: URL };
      forceRefresh?: boolean;
    },
    policyOnly: boolean,
    withValues = false,
  ): Promise<InternalDecision> {
    if (!token) return { ok: false, status: 401, rejection: 'missing_token' };
    requireLicense();
    const verified = await verifySessionToken(token, this.#signer, this.#opts.tokenClaim);
    if (!verified.ok) return { ok: false, status: 401, rejection: verified.reason };
    const { sessionId } = verified;
    const deny = (status: 401 | 403 | 502, rejection: Exclude<VaultDecision, { ok: true }>['rejection']) =>
      ({ ok: false, status, rejection, sessionId }) as const;

    const url = new URL(request.url);
    const schemeOk = url.protocol === 'https:' || (this.#opts.allowInsecureHttp && url.protocol === 'http:');
    const listed = !this.#opts.allowedHosts || this.#opts.allowedHosts.some(p => hostMatches(p, url.hostname));
    // Same rule as the remote client: attach a credential only on the scheme's default port.
    // `URL.port` is empty for https:443 and http:80, including when that port is written explicitly.
    // Reject before session or grant lookup so a hostname grant cannot cover another port.
    if (!schemeOk || url.port !== '' || !listed || url.username || url.password) return deny(403, 'host_not_allowed');

    const session = await this.#opts.storage.getSession({ sessionId });
    if (!session) return deny(401, 'not_found');

    if (
      session.sessionId !== sessionId ||
      !(await this.#valid('session', session)) ||
      !(session.expiresAt.getTime() > Date.now())
    )
      return deny(401, 'inactive');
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
    } else owners.push(...ownersFor(scope, principal));
    const allowed = (grant: GrantAccess) =>
      bindingId !== undefined
        ? grant.ownerKind === target.type && grant.ownerId === bindingId
        : usableBy(grant, principal);
    let grant: VaultGrant;
    let secret: string | undefined;
    const rows = await this.#opts.storage.listActiveGrantsForOwners({ ...scope, owners });
    // Owners are in precedence order. Two live grants for one owner and host is ambiguous: refuse, never guess.
    const matching = rows.filter(row => allowed(row) && row.hosts.some(h => hostMatches(h, url.hostname)));
    let match: StorageVaultGrant | undefined;
    for (const o of owners) {
      const mine = matching.filter(r => r.ownerKind === o.kind && r.ownerId === o.id);
      if (mine.length > 1) return deny(403, 'ambiguous_credential');
      if ((match = mine[0])) break;
    }
    if (!match || !(await this.#valid('grant', match))) return deny(403, 'no_credential');
    grant = publicGrant(match);
    secret = match.secretCiphertext;
    // The binding grant only names its parent; everything about the credential comes from the live parent row.
    let linkId: string | undefined;
    if (grant.credential.type === 'parent') {
      if (bindingId === undefined) return deny(403, 'policy_denied');
      const parent = await this.#parent(scope, principal, grant.credential.grantId);
      if (!parent || !parent.hosts.some(h => hostMatches(h, url.hostname))) return deny(403, 'no_credential');
      linkId = grant.id;
      grant = publicGrant(parent);
      secret = parent.secretCiphertext;
    }
    if (
      grant.revokedAt ||
      grant.orgId !== orgId ||
      // #parent already checked a linked parent's scope, which may be the user's org-level grant.
      (linkId === undefined && (grant.projectId !== projectId || grant.environmentId !== environmentId)) ||
      (linkId === undefined && !allowed({ ...grant, ownerKind: grant.owner.kind, ownerId: grant.owner.id })) ||
      !grant.hosts.some(h => hostMatches(h, url.hostname))
    )
      return deny(403, 'policy_denied');
    if (policyOnly) return { ok: true, session, grant, headers: {} };
    if (grant.credential.type === 'static') {
      if (!secret) return deny(403, 'no_credential');
      try {
        secret = await this.#openSecret(secret, grant.id);
      } catch (err) {
        return { ...deny(502, 'source_failed'), error: err };
      }
      const { header, prefix = '' } = grant.credential;
      return { ok: true, session, grant, headers: { [header]: `${prefix}${secret}` }, secrets: [secret] };
    }

    if (grant.credential.type === 'fields') {
      const { header, format } = grant.credential;
      if (!secret || (!withValues && (!header || !format))) return deny(403, 'no_credential');
      let values: Record<string, string>;
      try {
        values = JSON.parse(await this.#openSecret(secret, grant.id));
      } catch (err) {
        return { ...deny(502, 'source_failed'), error: err };
      }
      return {
        ok: true,
        session,
        grant,
        headers: header && format ? { [header]: fillFormat(format, values) } : {},
        ...(withValues && { values }),
        secrets: Object.values(values),
      };
    }

    const credential = grant.credential;
    if (credential.type !== 'source') return deny(403, 'no_credential');
    if (secret !== undefined) {
      try {
        secret = await this.#openSecret(secret, grant.id);
      } catch (err) {
        return { ...deny(502, 'source_failed'), error: err };
      }
    }
    const source = this.#opts.sources?.find(s => s.id === credential.source);
    if (!source) return deny(502, 'source_failed');
    if (!source.supports(session.target.type)) return deny(403, 'runtime_not_allowed');
    const params = credential.params ?? {};
    let sourceHosts: string[];
    try {
      sourceHosts = source.hostsFor(params);
    } catch (err) {
      return { ...deny(502, 'source_failed'), error: err };
    }
    if (!sourceHosts.some(h => hostMatches(h, url.hostname))) return deny(403, 'host_not_allowed');
    const cacheKey =
      JSON.stringify([grant.id, credential, url.hostname, revisions?.[linkId ?? grant.id], linkId]) + ':' + sessionId;
    const cached = this.#cache.get(cacheKey);
    if (!forceRefresh && cached && cached.until > Date.now()) {
      return {
        ok: true,
        session,
        grant,
        headers: { ...cached.headers },
        ...(cached.expiresAt && { expiresAt: new Date(cached.expiresAt) }),
      };
    }
    const marker = Symbol();
    this.#pending.set(cacheKey, marker);
    if (forceRefresh) this.#cache.delete(cacheKey);
    try {
      const resolved = await source.resolve({
        grant: structuredClone(grant),
        session: structuredClone(session),
        params: structuredClone(params),
        request: { method: request.method, url },
        ...(secret !== undefined && { secret }),
        forceRefresh,
      });
      const approved = {
        ok: true as const,
        session,
        grant,
        headers: resolved.headers,
        ...(resolved.expiresAt && { expiresAt: new Date(resolved.expiresAt) }),
      };
      if (this.#pending.get(cacheKey) !== marker) return approved;
      const ttl = Math.min((resolved.expiresAt?.getTime() ?? 0) - Date.now() - REFRESH_MARGIN_MS, MAX_CACHE_MS);
      if (ttl > 0) {
        const entry = { ...structuredClone(resolved), until: Date.now() + ttl };
        this.#cache.set(cacheKey, entry);
        const timer = setTimeout(
          () => {
            if (this.#cache.get(cacheKey) === entry) this.#cache.delete(cacheKey);
          },
          Math.min(ttl, 2_147_483_647),
        );
        timer.unref?.();
      } else this.#cache.delete(cacheKey);
      return approved;
    } catch (err) {
      return { ...deny(502, 'source_failed'), error: err };
    } finally {
      if (this.#pending.get(cacheKey) === marker) this.#pending.delete(cacheKey);
    }
  }

  /** Forward `request` upstream with the session's credential attached. */
  fetch({ token, request }: { token: string | null | undefined; request: Request }): Promise<Response> {
    return this.#fetch(token, request);
  }

  async #fetch(token: string | null | undefined, request: Request, context?: VaultToolContext): Promise<Response> {
    const url = new URL(request.url);
    const target = { method: request.method, url };
    const audit = (status: number, extra: Partial<VaultAuditRecord>) =>
      this.#opts.onAudit?.({
        at: new Date(),
        method: request.method,
        host: url.host,
        path: url.pathname,
        status,
        ...(context && Object.keys(context).length && { context }),
        ...extra,
      });

    const maxBodyBytes = this.#opts.maxBodyBytes ?? DEFAULT_VAULT_MAX_BODY_BYTES;
    // Read the header only. Touching `request.body` starts the stream.
    if (contentLengthExceeds(request.headers.get('content-length'), maxBodyBytes)) {
      await audit(413, {});
      return Response.json({ error: 'Request body too large' }, { status: 413 });
    }

    let references: ReturnType<typeof findReferences>;
    let filled: ReturnType<NonNullable<typeof references>['fill']> | undefined;
    const authorize = async (policyOnly: boolean, forceRefresh = false) => {
      try {
        return await this.#check({ token, request: target, forceRefresh }, policyOnly, references !== undefined);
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
    // Tool calls only: proxied sandbox traffic may carry this text literally.
    if (context) references = findReferences(request, body);
    const forwarded = new Headers(request.headers);
    stripTransportHeaders(forwarded);
    // `send` replaces these.
    for (const name of ['host', 'content-length', 'accept-encoding']) forwarded.delete(name);
    const sendsHeader = (name: string) => name === 'authorization' || forwarded.has(name);
    if (references && !references.allowedBy(decision.grant, sendsHeader)) {
      const { session, grant } = decision;
      await audit(403, {
        sessionId: session.sessionId,
        orgId: session.orgId,
        grantId: grant.id,
        rejection: 'reference_not_allowed',
      });
      return Response.json({ error: 'vault: reference_not_allowed' }, { status: 403 });
    }
    const send = (headers: Record<string, string>, deadline: number) => {
      const out = new Headers(request.headers);
      stripTransportHeaders(out);
      out.delete('host');
      // `authorization` is stripped as a transport header, but a filled reference there is the approved credential.
      for (const [k, v] of Object.entries(filled?.headers ?? {}))
        if (out.has(k) || k === 'authorization') out.set(k, v);
      try {
        for (const [k, v] of Object.entries(headers)) out.set(k, v);
      } catch {
        // The native error quotes the header value, which holds the secret.
        throw new TypeError('Vault credential is not a valid HTTP header');
      }
      out.delete('content-length');
      // Negotiate only codings decoded by fetch across supported runtimes.
      out.set('accept-encoding', 'gzip, deflate, br');
      const init: RequestInit = {
        signal: request.signal,
        method: request.method,
        headers: out,
        body: filled ? filled.body : body,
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
      if (session.metadata?.toolName || session.metadata?.agentId || session.metadata?.runId) {
        const { toolName, agentId, runId } = session.metadata;
        fields.context = {
          ...(toolName && { toolName }),
          ...(agentId && { agentId }),
          ...(runId && { runId }),
        };
      }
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
      if (references) {
        try {
          if (!latest.values) throw new Error('Missing Vault field values');
          filled = references.fill(latest.values);
        } catch {
          await audit(403, { ...fields, rejection: 'reference_not_allowed' });
          return Response.json({ error: 'vault: reference_not_allowed' }, { status: 403 });
        }
      }
      let response: Response;
      try {
        // Resolving the credential takes time, so the grant can reach its end date after it was authorized.
        const sent = send(
          approved.headers,
          Math.min(approved.session.expiresAt.getTime(), approved.grant.expiresAt?.getTime() ?? Infinity),
        );
        if (!sent && expired(approved.grant)) {
          await audit(403, { ...fields, rejection: 'no_credential' });
          return Response.json({ error: 'Vault grant expired' }, { status: 403 });
        }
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
    // Vault's own refusals hold no credential.
    if (!dispatched) return upstream;
    const headers = new Headers(upstream.headers);
    stripTransportHeaders(headers);
    // An unknown coding causes fetch to pass the entire encoded body through.
    const codings = (headers.get('content-encoding') ?? 'identity').split(',').map(c => c.trim().toLowerCase());
    // fetch doesn't know `identity` either, so it's only readable when nothing else was applied.
    const decoded =
      codings.every(coding => coding === 'identity') ||
      codings.every(coding => ['gzip', 'x-gzip', 'deflate', 'br'].includes(coding));
    if (upstream.body && !decoded && context) {
      await upstream.body.cancel().catch(() => {});
      return Response.json({ error: 'vault: response encoding cannot be checked' }, { status: 502 });
    }
    if (upstream.body && decoded) headers.delete('content-encoding');
    // Redaction can change the body's length.
    if (upstream.body) headers.delete('content-length');
    for (const name of ['set-cookie', ...Object.keys(decision.headers), ...Object.keys(filled?.headers ?? {})])
      headers.delete(name);
    const redact = createRedactor((decision as InternalDecision).secrets ?? [], decision.headers);
    for (const [name, value] of [...headers]) {
      const safe = redact.text(value);
      if (safe !== value) headers.set(name, safe);
    }
    return new Response(upstream.body && redact.body(upstream.body), {
      status: upstream.status,
      statusText: redact.text(upstream.statusText),
      headers,
    });
  }
}
