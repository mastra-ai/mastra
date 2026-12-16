/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { VAULT_TOKEN_HEADER } from '@internal/auth/vault';
import type { Vault } from '@internal/auth/vault';
import type { RequestContext } from '../../request-context';
import { getRequestUser } from '../../utils/dynamic-argument';

/** Request-context key holding the vault session token for the current run. */
export const VAULT_TOKEN_KEY = 'mastra__vaultToken';

/** `fetch` that runs through the vault: the matching grant's credential is attached, the secret never surfaces. */
export interface VaultClient {
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
}

export function agentVaultGrant({
  bindingId,
  identity,
  request,
}: {
  bindingId: string;
  identity: Pick<import('../../identity/ee/index').AgentIdentity, 'getToken'>;
  request: import('../../identity/ee/index').AgentTokenRequest;
}) {
  return async () => {
    const token = await identity.getToken(request);
    if (token.tokenType !== 'Bearer' || !(token.expiresAt.getTime() > Date.now()))
      throw new Error('Expected active agent bearer token');
    return `agent:${bindingId}:${token.token}`;
  };
}

/** Fetch-only transport for an execution server outside the trusted broker. */
export function createRemoteVaultClient({
  proxyUrl,
  getToken,
}: {
  proxyUrl: string;
  getToken: () => string | Promise<string>;
}): VaultClient {
  const proxy = new URL(proxyUrl);
  const local = ['localhost', '127.0.0.1', '[::1]'].includes(proxy.hostname);
  if (
    proxy.username ||
    proxy.password ||
    proxy.search ||
    proxy.hash ||
    (proxy.protocol !== 'https:' && !(local && proxy.protocol === 'http:'))
  )
    throw new Error('Expected HTTPS Vault proxy or local loopback');
  const base = proxy.href.replace(/\/$/, '');
  return {
    async fetch(input, init) {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.protocol !== 'https:' || url.port) throw new Error('Expected HTTPS upstream on default port');
      const headers = new Headers(request.headers);
      for (const name of ['host', 'authorization', 'cookie', 'proxy-authorization', 'x-sandbox-grant'])
        headers.delete(name);
      headers.set(VAULT_TOKEN_HEADER, await getToken());
      return fetch(`${base}/${url.host}${url.pathname}${url.search}`, {
        method: request.method,
        headers,
        body: request.body ? await request.arrayBuffer() : undefined,
        redirect: 'manual',
        credentials: 'omit',
        signal: request.signal,
      });
    },
  };
}

/** Binds a vault to a token lookup. The token is read per call so sessions started mid-run are picked up. */
export function createVaultClient({
  vault,
  getToken,
}: {
  vault: Vault;
  getToken: () => string | null | undefined;
}): VaultClient {
  return {
    fetch: (input, init) => vault.fetch({ token: getToken(), request: new Request(input, init) }),
  };
}

/** @internal A tool owns only sessions it creates, never a caller's token. */
export function toolVaultScope(vault: Vault, context?: RequestContext, agentId?: string) {
  const explicit = context?.getRaw(VAULT_TOKEN_KEY);
  const orgId = context?.getRaw('organizationId');
  const userId = getRequestUser(context)?.id;
  let sessionId: string | undefined;
  let pending: Promise<string> | undefined;
  let closed = false;
  const client: VaultClient = {
    async fetch(input, init) {
      if (closed) throw new Error('Vault tool session has ended');
      const request = new Request(input, init);
      if (typeof explicit === 'string') return vault.fetch({ token: explicit, request });
      if (!userId && !agentId) return vault.fetch({ token: undefined, request });
      if (typeof orgId !== 'string' || !orgId.trim()) throw new Error('Vault requires a trusted organizationId');
      if (!pending) {
        sessionId = crypto.randomUUID();
        pending = vault.startSession({
          sessionId,
          orgId,
          metadata: vault.toolScope && { ...vault.toolScope },
          user: userId ? { kind: 'user', id: userId } : undefined,
          agent: agentId ? { kind: 'agent', id: agentId } : undefined,
        });
      }
      return vault.fetch({ token: await pending, request });
    },
  };
  return {
    client,
    async close() {
      closed = true;
      if (sessionId) {
        try {
          await pending;
        } finally {
          await vault.endSession({ sessionId });
        }
      }
    },
  };
}
