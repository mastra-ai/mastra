/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { MastraBase } from '@internal/core/base';
import { RegisteredLogger } from '@internal/core/logger';
import { mintSessionToken, verifySessionToken } from './token';
import type { GrantSigner, VaultAuditRecord, VaultRejection, VaultStore, VaultSubject } from './types';

/** Headers a caller may never set or receive through the vault. */
const STRIPPED_HEADERS = ['authorization', 'cookie', 'proxy-authorization', 'x-vault-token'];

export interface VaultOptions {
  store: VaultStore;
  signer: GrantSigner;
  /** Hosts the vault will ever forward to. Grants for other hosts are ignored. */
  allowedHosts: string[];
  onAudit?: (record: VaultAuditRecord) => void;
  fetch?: typeof fetch;
}

export type VaultFetchResult = Response;

/**
 * Credential broker: agents, tools and sandboxes hold only a session token;
 * the vault resolves the real credential for the session's agent (then user)
 * and attaches it on the way upstream, so secrets never reach the model,
 * tool code or sandbox.
 */
export class Vault extends MastraBase {
  #opts: VaultOptions;
  #fetch: typeof fetch;

  constructor(opts: VaultOptions) {
    super({ component: RegisteredLogger.AUTH, name: 'Vault' });
    this.#opts = opts;
    this.#fetch = opts.fetch ?? globalThis.fetch;
  }

  /** Token to hand to a sandbox or run. Carries only the session id. */
  mintToken(sessionId: string): Promise<string> {
    return mintSessionToken(sessionId, this.#opts.signer);
  }

  /** Forward `request` upstream with the session owner's credential attached. */
  async fetch(token: string | null | undefined, request: Request): Promise<VaultFetchResult> {
    const url = new URL(request.url);
    const audit = (status: number, extra: Partial<VaultAuditRecord> = {}) =>
      this.#opts.onAudit?.({
        sessionId: '',
        method: request.method,
        host: url.host,
        path: url.pathname,
        status,
        ...extra,
      });
    const reject = (status: number, rejection: VaultRejection, sessionId = '') => {
      audit(status, { rejection, sessionId });
      return Response.json({ error: `vault: ${rejection}` }, { status });
    };

    if (!token) return reject(401, 'missing_token');
    const verified = await verifySessionToken(token, this.#opts.signer);
    if (!verified.ok) return reject(401, verified.reason);
    const { sessionId } = verified;

    if (url.protocol !== 'https:' || !this.#opts.allowedHosts.includes(url.host)) {
      return reject(403, 'host_not_allowed', sessionId);
    }

    const session = await this.#opts.store.getSession(sessionId);
    if (!session) return reject(401, 'not_found', sessionId);
    if (!session.active) return reject(401, 'inactive', sessionId);

    const owners = [session.agent, session.user].filter((s): s is VaultSubject => !!s);
    const found = await this.#opts.store.findGrant(owners, session.orgId, url.host);
    if (!found) return reject(403, 'no_credential', sessionId);

    const headers = new Headers(request.headers);
    for (const h of STRIPPED_HEADERS) headers.delete(h);
    headers.set(found.grant.header, `${found.grant.prefix ?? ''}${found.secret}`);

    const upstream = await this.#fetch(url, {
      method: request.method,
      headers,
      body: request.body,
      redirect: 'manual',
      // @ts-expect-error -- required by undici when streaming a body
      duplex: request.body ? 'half' : undefined,
    });
    const out = new Headers(upstream.headers);
    out.delete('set-cookie');
    audit(upstream.status, { sessionId, grantId: found.grant.id });
    return new Response(upstream.body, { status: upstream.status, headers: out });
  }
}
