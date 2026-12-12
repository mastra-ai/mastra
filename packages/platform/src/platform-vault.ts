import type { VaultClient } from '@mastra/core/vault/ee';

/** Server-side client for the Platform sandbox proxy. */
export class PlatformVault implements VaultClient {
  readonly #proxy: URL;
  readonly #getGrant: () => string | Promise<string>;

  constructor(options: { proxyUrl: string; getGrant: () => string | Promise<string> }) {
    this.#proxy = new URL(options.proxyUrl);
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
    if (url.origin === 'https://api.github.com') {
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
    outbound.headers.set('authorization', `Bearer ghp_placeholder${'0'.repeat(25)}`);
    outbound.headers.set('x-sandbox-grant', await this.#getGrant());
    return fetch(outbound, { redirect: 'manual' });
  }
}
