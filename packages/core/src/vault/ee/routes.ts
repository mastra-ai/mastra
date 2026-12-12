/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { VAULT_TOKEN_HEADER } from '@internal/auth/vault';
import type { Vault } from '@internal/auth/vault';
import { registerApiRoute } from '../../server';
import type { ApiRoute } from '../../server/types';

export const VAULT_PROXY_PATH = '/vault/proxy';

export interface VaultProxyRouteOptions {
  /** Vault to proxy through. Defaults to the one configured on `Mastra`. */
  vault?: Vault;
}

/**
 * `ALL /vault/proxy/:host/*` forwards to `https://:host/*` through the vault, for sandboxes and
 * other out-of-process code that holds a session token but must never hold secrets.
 * The session token is the credential, so the route skips Mastra auth.
 */
export function vaultProxyRoutes(options: VaultProxyRouteOptions = {}): ApiRoute[] {
  return [
    registerApiRoute(`${VAULT_PROXY_PATH}/:host/*`, {
      method: 'ALL',
      requiresAuth: false,
      handler: async c => {
        const vault = options.vault ?? c.get('mastra').getVault();
        if (!vault) return new Response('Vault is not configured', { status: 501 });

        const incoming = new URL(c.req.url);
        const host = c.req.param('host');
        const prefix = `${VAULT_PROXY_PATH}/${host}`;
        const rest = incoming.pathname.slice(incoming.pathname.indexOf(prefix) + prefix.length);
        const target = new URL(`https://${host}${rest || '/'}${incoming.search}`);
        if (target.host !== host) return new Response('Invalid host', { status: 400 });

        const headers = new Headers(c.req.raw.headers);
        headers.delete('host');

        const method = c.req.method;
        const hasBody = method !== 'GET' && method !== 'HEAD';
        return vault.fetch({
          token: headers.get(VAULT_TOKEN_HEADER),
          request: new Request(target, {
            method,
            headers,
            body: hasBody ? c.req.raw.body : undefined,
            // @ts-expect-error -- `duplex` is required by undici for streaming bodies but missing from lib.dom
            duplex: hasBody ? 'half' : undefined,
          }),
        });
      },
    }),
  ];
}
