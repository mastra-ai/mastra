export interface PlatformVaultAdapter {
  host: string;
  prefix: string;
  paths?: Record<string, string>;
  authorization?: string;
}

export function githubPlatformVault(): PlatformVaultAdapter[] {
  const authorization = `Bearer ghp_placeholder${'0'.repeat(25)}`;
  return [
    { host: 'api.github.com', prefix: '/api/v3', paths: { '/graphql': '/api/graphql' }, authorization },
    { host: 'github.com', prefix: '/v1/vault/git', authorization },
  ];
}

export type PlatformVaultOptions = { proxyUrl: string; adapters: PlatformVaultAdapter[] } & (
  | { getGrant: () => string | Promise<string>; egress?: never }
  | { egress: true; getGrant?: never }
);

function sandboxOptions(): PlatformVaultOptions {
  const { SANDBOX_VAULT, GH_HOST, GH_TOKEN } = process.env;
  const adapters = githubPlatformVault();
  if (
    SANDBOX_VAULT !== '1' ||
    !GH_HOST ||
    `Bearer ${GH_TOKEN}` !== adapters[0]?.authorization ||
    new URL(`https://${GH_HOST}`).host !== GH_HOST
  ) {
    throw new Error('Expected a Platform Vault sandbox or explicit proxy options');
  }
  return { proxyUrl: `https://${GH_HOST}`, adapters, egress: true };
}

/** Server-side client for the Platform sandbox proxy. */
export class PlatformVault {
  readonly #proxy: URL;
  readonly #getGrant?: () => string | Promise<string>;

  readonly #routes = new Map<string, PlatformVaultAdapter>();
  constructor(options: PlatformVaultOptions = sandboxOptions()) {
    for (const adapter of options.adapters) {
      const { host, prefix, paths } = adapter;
      if (
        this.#routes.has(host) ||
        new URL(`https://${host}`).hostname !== host ||
        [prefix, ...Object.values(paths ?? {})].some(path => !/^\/[a-zA-Z0-9_-]+(?:\/[a-zA-Z0-9_-]+)*$/.test(path))
      )
        throw new Error('Invalid Platform Vault host or route prefix');
      this.#routes.set(host, { ...adapter, paths: { ...paths } });
    }
    this.#proxy = new URL(options.proxyUrl);
    if (this.#proxy.href !== this.#proxy.origin + '/') throw new Error('Expected Vault proxy origin');
    if (!options.egress && !options.getGrant) throw new Error('Expected getGrant');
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
    const adapter = url.protocol === 'https:' ? this.#routes.get(url.host) : undefined;
    if (!adapter) throw new Error('Unsupported Platform Vault origin');
    target.pathname = adapter.paths?.[url.pathname] ?? `${adapter.prefix}${url.pathname}`;
    target.search = url.search;
    const outbound = new Request(target, request);
    for (const header of ['authorization', 'cookie', 'host', 'proxy-authorization', 'x-mastra-vault-token'])
      outbound.headers.delete(header);
    if (adapter.authorization) outbound.headers.set('authorization', adapter.authorization);
    outbound.headers.delete('x-sandbox-grant');
    if (this.#getGrant) outbound.headers.set('x-sandbox-grant', await this.#getGrant());
    return fetch(outbound, { redirect: 'manual' });
  }
}
