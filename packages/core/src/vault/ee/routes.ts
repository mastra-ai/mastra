/**
 * @license Mastra Enterprise License - see ee/LICENSE
 */
import { contentLengthExceeds, VAULT_TOKEN_HEADER } from '@internal/auth/vault';
import type { Vault } from '@internal/auth/vault';
import { registerApiRoute } from '../../server';
import type { ApiRoute } from '../../server/types';
import { githubVaultRoutes } from './github';

export const VAULT_PROXY_PATH = '/vault/proxy';

/** Hostname only: no scheme, userinfo, port, path, query, or fragment. */
function isBareHostname(host: string | undefined): host is string {
  return (
    !!host &&
    host.length <= 253 &&
    /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/i.test(host)
  );
}

export interface VaultProxyRouteOptions {
  /** Vault to proxy through. Defaults to the one configured on `Mastra`. */
  vault?: Vault;
  githubCli?: boolean;
}

/**
 * `ALL /vault/proxy/:host/*` forwards to `https://:host/*` through the vault, for sandboxes and
 * other out-of-process code that holds a session token but must never hold secrets.
 * The session token is the credential, so the route skips Mastra auth.
 */
export function vaultProxyRoutes(options: VaultProxyRouteOptions = {}): ApiRoute[] {
  const routes: { path: string; kind: 'generic' | 'git' | 'api' | 'graphql' }[] = [
    { path: `${VAULT_PROXY_PATH}/:host/*`, kind: 'generic' },
  ];
  if (options.githubCli)
    routes.push(
      { path: githubVaultRoutes.git + '*', kind: 'git' },
      { path: githubVaultRoutes.api + '*', kind: 'api' },
      { path: githubVaultRoutes.graphql, kind: 'graphql' },
    );
  return routes.map(({ path, kind }) =>
    registerApiRoute(path, {
      method: 'ALL',
      requiresAuth: false,
      handler: async c => {
        const vault = options.vault ?? c.get('mastra').getVault();
        if (!vault) return new Response('Vault is not configured', { status: 501 });

        const incoming = new URL(c.req.url);
        const host = kind === 'generic' ? c.req.param('host') : kind === 'git' ? 'github.com' : 'api.github.com';
        if (kind === 'generic' && !isBareHostname(host)) return new Response('Invalid host', { status: 400 });
        const prefix = kind === 'generic' ? `${VAULT_PROXY_PATH}/${host}` : githubVaultRoutes[kind];
        const suffix = incoming.pathname.slice(incoming.pathname.indexOf(prefix) + prefix.length);
        if (
          kind === 'git' &&
          !githubVaultRoutes.gitAllow.some(
            rule =>
              rule.method === c.req.method &&
              new RegExp(rule.path).test(suffix) &&
              (!rule.query ||
                (incoming.searchParams.getAll('service').length === 1 &&
                  rule.query.service.some(value => value === incoming.searchParams.get('service')))),
          )
        )
          return new Response('Invalid Git request', { status: 403 });
        const rest = kind === 'generic' ? suffix : kind === 'graphql' ? '/graphql' : `/${suffix}`;
        let target: URL;
        try {
          target = new URL(`https://${host}${rest || '/'}${incoming.search}`);
        } catch {
          return new Response('Invalid host', { status: 400 });
        }
        if (target.protocol !== 'https:' || target.port !== '' || target.hostname !== host?.toLowerCase()) {
          return new Response('Invalid host', { status: 400 });
        }

        const headers = new Headers(c.req.raw.headers);
        headers.delete('host');

        const method = c.req.method;
        const hasBody = method !== 'GET' && method !== 'HEAD';
        if (hasBody && contentLengthExceeds(headers.get('content-length'), vault.maxBodyBytes)) {
          return Response.json({ error: 'Request body too large' }, { status: 413 });
        }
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
  );
}
