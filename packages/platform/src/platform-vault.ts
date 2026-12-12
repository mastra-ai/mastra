import type { VaultClient } from '@mastra/core/vault/ee';

/** Server-side client for the Platform sandbox proxy. */
export class PlatformVault implements VaultClient {
  readonly #proxy: URL;
  readonly #getGrant?: () => string | Promise<string>;

  readonly #routes = new Map<string, string>();

  constructor(
    options: { proxyUrl?: string; getGrant?: () => string | Promise<string>; routes?: Record<string, string> } = {},
  ) {
    for (const [host, prefix] of Object.entries(options.routes ?? {})) {
      if (!/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(prefix) || new URL(`https://${host}`).host !== host)
        throw new Error('Invalid Platform Vault host or route prefix');
      this.#routes.set(host, prefix);
    }
    const host = process.env.SANDBOX_VAULT === '1' ? process.env.GH_HOST : undefined;
    const proxyUrl = options.proxyUrl ?? (host && `https://${host}`);
    if (!proxyUrl) throw new Error('PlatformVault requires a Vault-enabled sandbox or proxyUrl and getGrant');
    this.#proxy = new URL(proxyUrl);
    if (!options.getGrant && (!host || this.#proxy.origin !== `https://${host}`)) {
      throw new Error('PlatformVault requires getGrant outside the sandbox proxy');
    }
    if (
      this.#proxy.protocol !== 'https:' &&
      !(this.#proxy.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(this.#proxy.hostname))
    ) {
      throw new Error('Vault proxy requires HTTPS outside localhost');
    }
    this.#getGrant = options.getGrant;
  }

  async fetch(input: string | URL | Request, init?: RequestInit) {
    const request = new Request(input, init);
    const url = new URL(request.url);
    const target = new URL(this.#proxy.origin);
    const prefix = url.protocol === 'https:' ? this.#routes.get(url.host) : undefined;
    if (prefix) {
      target.pathname = `${prefix}${url.pathname}`;
    } else if (url.origin === 'https://api.github.com') {
      target.pathname = url.pathname === '/graphql' ? '/api/graphql' : `/api/v3${url.pathname}`;
    } else if (url.origin === 'https://github.com') {
      target.pathname = `/v1/vault/git${url.pathname}`;
    } else {
      throw new Error('Unsupported Platform Vault origin');
    }
    target.search = url.search;
    const outbound = new Request(target, request);
    for (const header of ['authorization', 'cookie', 'host', 'proxy-authorization', 'x-mastra-vault-token'])
      outbound.headers.delete(header);
    if (!prefix) outbound.headers.set('authorization', `Bearer ghp_placeholder${'0'.repeat(25)}`);
    outbound.headers.delete('x-sandbox-grant');
    if (this.#getGrant) outbound.headers.set('x-sandbox-grant', await this.#getGrant());
    return fetch(outbound, { redirect: 'manual' });
  }
}
