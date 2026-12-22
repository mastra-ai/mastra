import { signTicket, verifyTicket } from './token';
import type { GrantSigner, VaultCaller, VaultCallerInput, VaultGrant } from './index';

/** One field the user is asked to fill in. Names are referenced as `{{vault:<ref>.<name>}}`. */
export interface VaultRequestField {
  name: string;
  /** Shown next to the input. Written by the model, so hosts render it as untrusted text. */
  label?: string;
  /** `false` for non-secret values such as a username. Defaults to `true`. */
  secret?: boolean;
}

/** What a host needs to render the form. Never contains a submitted value. */
export interface VaultCredentialRequest {
  id: string;
  /** Signed copy of this request. Send it back with the answer; it holds no secret and only works for `userId`. */
  ticket: string;
  orgId: string;
  projectId?: string;
  environmentId?: string;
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
  expiresAt: Date;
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
  /**
   * Opens a request for the authenticated caller. Agent-only callers can't ask a user for credentials.
   * Nothing is stored: the suspended run holds the ticket, so any server sharing the signer can answer it.
   */
  create(caller: VaultCaller, input: NewVaultCredentialRequest): Promise<VaultCredentialRequest>;
  /** The request in `ticket`, or `null` unless Vault signed it for this caller. May have expired. */
  open(input: { ticket: string; caller: VaultCaller }): Promise<VaultCredentialRequest | null>;
  /**
   * Stores the values as a grant owned by the user and delegated to the requesting agent. One use only.
   * Replaces field credentials the same agent already holds from this user when the new hosts cover all of theirs.
   */
  submit(input: {
    ticket: string;
    requestContext?: VaultCallerInput['requestContext'];
    values: Record<string, string>;
    hosts?: string[];
  }): Promise<VaultGrant>;
  /** The live grant that answered this request, if any. */
  answer(request: VaultCredentialRequest): Promise<VaultGrant | null>;
}

export const DEFAULT_REQUEST_TTL_MS = 10 * 60_000;
const MAX_REQUEST_TTL_MS = 60 * 60_000;
const MAX_LABEL = 120;
const MAX_REASON = 500;
const MAX_HOSTS = 10;
const FIELD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;
// A wildcard needs at least two labels after it, so `*.com` is refused.
const HOST = /^((\*\.)?[a-z0-9-]+(\.[a-z0-9-]+)+\.?|[a-z0-9-]+|\[[0-9a-f:.]+\])$/;

export class VaultRequestError extends Error {
  constructor(
    readonly code: 'not_found' | 'invalid' | 'expired' | 'already_used' | 'forbidden',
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

const userOf = ({ principal }: VaultCaller) => ('userId' in principal ? principal.userId : undefined);
const agentOf = ({ principal }: VaultCaller) => ('agentId' in principal ? principal.agentId : undefined);

export function createVaultRequests(deps: {
  signer: GrantSigner;
  caller(input: VaultCallerInput): Promise<VaultCaller | null>;
  /** Must fail without side effects when a grant with this `id` was ever stored. */
  createGrant(input: {
    id: string;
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
  listGrants(input: {
    orgId: string;
    projectId?: string;
    environmentId?: string;
    userId: string;
  }): Promise<VaultGrant[]>;
}): VaultRequests {
  const read = async (ticket: string): Promise<VaultCredentialRequest | null> => {
    const claims = (await verifyTicket(ticket, deps.signer)) as
      | (Omit<VaultCredentialRequest, 'ticket' | 'expiresAt'> & { expiresAt: string })
      | null;
    return claims && { ...claims, ticket, expiresAt: new Date(claims.expiresAt) };
  };
  const belongsTo = (r: VaultCredentialRequest, caller: VaultCaller) =>
    r.userId === userOf(caller) &&
    r.agentId === agentOf(caller) &&
    r.orgId === caller.orgId &&
    r.projectId === caller.projectId &&
    r.environmentId === caller.environmentId;
  const scopeOf = ({ orgId, projectId, environmentId, userId }: VaultCredentialRequest) => ({
    orgId,
    projectId,
    environmentId,
    userId,
  });
  const answer = async (r: VaultCredentialRequest) =>
    (await deps.listGrants(scopeOf(r))).find(g => g.id === r.id) ?? null;

  return {
    answer,

    async create(caller, input) {
      const userId = userOf(caller);
      if (!userId) throw new VaultRequestError('forbidden', 'Only a signed-in user can be asked for credentials');
      const agentId = agentOf(caller);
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

      const request = {
        id: crypto.randomUUID(),
        orgId: caller.orgId,
        ...(caller.projectId !== undefined && { projectId: caller.projectId }),
        ...(caller.environmentId !== undefined && { environmentId: caller.environmentId }),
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
        expiresAt: new Date(Date.now() + ttlMs),
      };
      return { ...request, ticket: await signTicket(request, deps.signer) };
    },

    async open({ ticket, caller }) {
      const r = await read(ticket);
      return r && belongsTo(r, caller) ? r : null;
    },

    async submit({ ticket, requestContext, values, hosts }) {
      const r = await read(ticket);
      const caller = r && (await deps.caller({ requestContext, agentId: r.agentId, toolName: r.toolName }));
      // A request made for someone else looks the same as a forged one.
      if (!r || !caller || !belongsTo(r, caller))
        throw new VaultRequestError('not_found', 'Credential request not found');
      if (!(r.expiresAt.getTime() > Date.now()))
        throw new VaultRequestError('expired', 'Credential request has expired');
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

      try {
        return await deps.createGrant({
          // The store refuses a repeated grant ID, even a revoked one, which makes the ticket single use.
          id: r.id,
          ...scopeOf(r),
          ...(r.agentId && { delegateAgentId: r.agentId }),
          label: r.label,
          hosts: chosen,
          values: { ...values },
          ...(r.header && { header: r.header, format: r.format }),
        });
      } catch (err) {
        if (await answer(r).catch(() => null))
          throw new VaultRequestError('already_used', 'Credential request was already answered');
        // Grant validation never echoes values; anything else is reported generically.
        if (err instanceof TypeError || (err instanceof Error && err.message.startsWith('A Vault grant')))
          throw new VaultRequestError('invalid', err.message);
        throw new VaultRequestError('invalid', 'Could not store the credential');
      }
    },
  };
}
