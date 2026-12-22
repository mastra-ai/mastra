import type { VaultCaller, VaultGrant } from './index';

/** One field the user is asked to fill in. Names are referenced as `{{vault:<ref>.<name>}}`. */
export interface VaultRequestField {
  name: string;
  /** Shown next to the input. Written by the model, so hosts render it as untrusted text. */
  label?: string;
  /** `false` for non-secret values such as a username. Defaults to `true`. */
  secret?: boolean;
}

export type VaultRequestStatus = 'pending' | 'submitting' | 'fulfilled' | 'declined' | 'expired';

/** What a host needs to render the form. Never contains a submitted value. */
export interface VaultCredentialRequest {
  id: string;
  orgId: string;
  userId: string;
  agentId?: string;
  toolName?: string;
  runId?: string;
  toolCallId?: string;
  /** Written by the model. Untrusted. */
  label: string;
  /** Written by the model. Untrusted. */
  reason?: string;
  /** Destinations the credential will be usable on. The user may remove hosts but never add one. */
  hosts: string[];
  fields: VaultRequestField[];
  /** With `format`, `ctx.vault.fetch` sends the stored credential in this header by itself. */
  header?: string;
  /** Header value with `{{field}}` placeholders, e.g. `Bearer {{token}}`. */
  format?: string;
  status: VaultRequestStatus;
  createdAt: Date;
  expiresAt: Date;
  grantId?: string;
}

export interface NewVaultCredentialRequest {
  label: string;
  reason?: string;
  hosts: string[];
  fields: VaultRequestField[];
  header?: string;
  format?: string;
  toolName?: string;
  runId?: string;
  toolCallId?: string;
  ttlMs?: number;
}

export interface VaultRequests {
  /** Opens a request for the authenticated caller. Agent-only callers can't ask a user for credentials. */
  create(caller: VaultCaller, input: NewVaultCredentialRequest): Promise<VaultCredentialRequest>;
  /** Returns the request only to the user it was made for. */
  get(input: { id: string; userId: string }): Promise<VaultCredentialRequest | null>;
  /**
   * Stores the values as a grant owned by the user and delegated to the requesting agent. One use only.
   * Replaces field credentials the same agent already holds from this user for any of the same hosts.
   */
  submit(input: {
    id: string;
    userId: string;
    values: Record<string, string>;
    hosts?: string[];
  }): Promise<VaultCredentialRequest>;
  decline(input: { id: string; userId: string }): Promise<VaultCredentialRequest>;
}

export const DEFAULT_REQUEST_TTL_MS = 10 * 60_000;
const MAX_REQUEST_TTL_MS = 60 * 60_000;
const MAX_PENDING_PER_USER = 5;
const MAX_LABEL = 120;
const MAX_REASON = 500;
const MAX_HOSTS = 10;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// A wildcard needs at least two labels after it, so `*.com` is refused.
const HOST = /^((\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\.?|[a-z0-9-]+|\[[0-9a-f:.]+\])$/;

export class VaultRequestError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid' | 'expired' | 'already_used' | 'quota' | 'forbidden',
    message: string,
  ) {
    super(message);
    this.name = 'VaultRequestError';
  }
}

function assertHosts(hosts: unknown): asserts hosts is string[] {
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_HOSTS)
    throw new VaultRequestError('invalid', `A credential request needs 1 to ${MAX_HOSTS} hosts`);
  for (const host of hosts) {
    if (typeof host !== 'string' || host.length > 253 || !HOST.test(host) || host.startsWith('*.['))
      throw new VaultRequestError('invalid', `Invalid credential request host: ${String(host).slice(0, 80)}`);
  }
}

/** Checked when the request opens, so a bad format never costs the user a filled-in form. */
function assertHeaderFormat(header: unknown, format: unknown, names: Set<string>) {
  if (header === undefined && format === undefined) return;
  if (typeof header !== 'string' || typeof format !== 'string')
    throw new VaultRequestError('invalid', 'A credential request needs both header and format, or neither');
  const used = [...format.matchAll(/\{\{([^{}]*)\}\}/g)].map(m => m[1]!);
  if (used.length === 0 || used.some(name => !names.has(name)))
    throw new VaultRequestError('invalid', 'Credential request format must use the requested fields as {{field}}');
  try {
    new Headers([[header, format]]);
  } catch {
    throw new VaultRequestError('invalid', 'Credential request header is not a valid HTTP header');
  }
}

function publicCopy(r: VaultCredentialRequest): VaultCredentialRequest {
  return structuredClone(r);
}

/**
 * Prototype store: requests live in this process. A durable storage domain replaces it before this ships.
 */
export function createVaultRequests(deps: {
  createGrant(input: {
    orgId: string;
    projectId?: string;
    environmentId?: string;
    userId: string;
    delegateAgentId?: string;
    label: string;
    hosts: string[];
    values: Record<string, string>;
    header?: string;
    format?: string;
  }): Promise<VaultGrant>;
  now?: () => number;
}): VaultRequests {
  const now = deps.now ?? Date.now;
  const requests = new Map<string, VaultCredentialRequest & { projectId?: string; environmentId?: string }>();

  const expire = (r: VaultCredentialRequest) => {
    if (r.status === 'pending' && r.expiresAt.getTime() <= now()) r.status = 'expired';
  };
  const owned = (id: string, userId: string) => {
    const r = typeof id === 'string' ? requests.get(id) : undefined;
    // A request made for someone else looks the same as a missing one.
    if (!r || !userId || r.userId !== userId) throw new VaultRequestError('not_found', 'Credential request not found');
    expire(r);
    return r;
  };

  return {
    async create(caller, input) {
      const userId = 'userId' in caller.principal ? caller.principal.userId : undefined;
      if (!userId) throw new VaultRequestError('forbidden', 'Only a signed-in user can be asked for credentials');
      const agentId = 'agentId' in caller.principal ? caller.principal.agentId : undefined;
      const { label, reason, fields } = input;
      if (typeof label !== 'string' || !label.trim() || label.length > MAX_LABEL)
        throw new VaultRequestError('invalid', `Credential request label must be 1 to ${MAX_LABEL} characters`);
      if (reason !== undefined && (typeof reason !== 'string' || reason.length > MAX_REASON))
        throw new VaultRequestError('invalid', `Credential request reason must be up to ${MAX_REASON} characters`);
      assertHosts(input.hosts);
      if (!Array.isArray(fields) || fields.length === 0 || fields.length > 10)
        throw new VaultRequestError('invalid', 'A credential request needs 1 to 10 fields');
      const names = new Set<string>();
      for (const f of fields) {
        if (!f || typeof f.name !== 'string' || !FIELD_NAME.test(f.name) || names.has(f.name))
          throw new VaultRequestError('invalid', `Invalid credential request field: ${String(f?.name).slice(0, 64)}`);
        if (f.label !== undefined && (typeof f.label !== 'string' || f.label.length > MAX_LABEL))
          throw new VaultRequestError('invalid', `Field label must be up to ${MAX_LABEL} characters`);
        names.add(f.name);
      }
      assertHeaderFormat(input.header, input.format, names);
      const ttlMs = input.ttlMs ?? DEFAULT_REQUEST_TTL_MS;
      if (!Number.isFinite(ttlMs) || ttlMs <= 0 || ttlMs > MAX_REQUEST_TTL_MS)
        throw new VaultRequestError('invalid', 'Credential request ttlMs is out of range');

      let pending = 0;
      for (const r of requests.values()) {
        expire(r);
        if (r.userId === userId && r.orgId === caller.orgId && r.status === 'pending') pending++;
      }
      if (pending >= MAX_PENDING_PER_USER)
        throw new VaultRequestError('quota', 'Too many open credential requests for this user');

      const created = now();
      const request = {
        id: crypto.randomUUID(),
        orgId: caller.orgId,
        projectId: caller.projectId,
        environmentId: caller.environmentId,
        userId,
        ...(agentId && { agentId }),
        ...(input.toolName && { toolName: input.toolName }),
        ...(input.runId && { runId: input.runId }),
        ...(input.toolCallId && { toolCallId: input.toolCallId }),
        label: label.trim(),
        ...(reason && { reason }),
        hosts: [...input.hosts],
        fields: fields.map(f => ({ name: f.name, ...(f.label && { label: f.label }), secret: f.secret !== false })),
        ...(input.header && { header: input.header, format: input.format }),
        status: 'pending' as const,
        createdAt: new Date(created),
        expiresAt: new Date(created + ttlMs),
      };
      requests.set(request.id, request);
      const { projectId: _p, environmentId: _e, ...out } = request;
      return publicCopy(out);
    },

    async get({ id, userId }) {
      try {
        const { projectId: _p, environmentId: _e, ...out } = owned(id, userId);
        return publicCopy(out);
      } catch (err) {
        if (err instanceof VaultRequestError && err.code === 'not_found') return null;
        throw err;
      }
    },

    async submit({ id, userId, values, hosts }) {
      const r = owned(id, userId);
      if (r.status === 'expired') throw new VaultRequestError('expired', 'Credential request has expired');
      if (r.status !== 'pending') throw new VaultRequestError('already_used', 'Credential request is no longer open');
      if (!values || typeof values !== 'object' || Array.isArray(values))
        throw new VaultRequestError('invalid', 'Submit the requested fields');
      const expected = r.fields.map(f => f.name);
      const given = Object.keys(values);
      if (given.length !== expected.length || !expected.every(n => given.includes(n)))
        throw new VaultRequestError('invalid', `Submit exactly these fields: ${expected.join(', ')}`);
      const chosen = hosts ?? r.hosts;
      assertHosts(chosen);
      const extra = chosen.filter(h => !r.hosts.includes(h));
      if (extra.length) throw new VaultRequestError('invalid', `Hosts were not requested: ${extra.join(', ')}`);

      // Claim before the async grant write so a concurrent submit can't create a second grant.
      r.status = 'submitting';
      try {
        const grant = await deps.createGrant({
          orgId: r.orgId,
          projectId: r.projectId,
          environmentId: r.environmentId,
          userId,
          ...(r.agentId && { delegateAgentId: r.agentId }),
          label: r.label,
          hosts: chosen,
          values: { ...values },
          ...(r.header && { header: r.header, format: r.format }),
        });
        r.status = 'fulfilled';
        r.grantId = grant.id;
        r.hosts = [...chosen];
      } catch (err) {
        r.status = 'pending';
        // Grant validation never echoes values; anything else is reported generically.
        if (err instanceof TypeError || (err instanceof Error && err.message.startsWith('A Vault grant')))
          throw new VaultRequestError('invalid', err.message);
        throw new VaultRequestError('invalid', 'Could not store the credential');
      }
      const { projectId: _p, environmentId: _e, ...out } = r;
      return publicCopy(out);
    },

    async decline({ id, userId }) {
      const r = owned(id, userId);
      if (r.status !== 'pending') throw new VaultRequestError('already_used', 'Credential request is no longer open');
      r.status = 'declined';
      const { projectId: _p, environmentId: _e, ...out } = r;
      return publicCopy(out);
    },
  };
}
