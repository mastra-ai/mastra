import { CODEX_CATALOG_URL } from '@mastra/code-sdk/providers/codex-catalog';

/**
 * Wraps a fetch so requests for the Codex model catalog go to `base`, a local server, or fail as unreachable without one.
 * The catalog address itself is fixed, because those requests carry the account's token. Other requests are unchanged.
 */
export function withLocalCodexCatalog(realFetch: typeof fetch, base?: string): typeof fetch {
  return async (input, init) => {
    const url = new URL(input instanceof Request ? input.url : input);
    if (url.origin + url.pathname !== CODEX_CATALOG_URL) return realFetch(input, init);
    if (!base) throw new TypeError('fetch failed: no Codex catalog is served in this test');
    return realFetch(new URL(url.pathname + url.search, base), init);
  };
}
