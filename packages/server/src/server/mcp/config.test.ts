import { Mastra } from '@mastra/core/mastra';
import type { ServerConfig, ServerMCPCardConfig } from '@mastra/core/server';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SERVER_ROUTES } from '../server-adapter/routes';

import {
  getBuiltinMCPTransportOptions,
  isBuiltinMCPEnabled,
  resolveBuiltinMCPConfig,
  resolveBuiltinMCPPath,
  validateBuiltinMCPCard,
} from './config';
import { BUILTIN_MCP_HTTP_ROUTE, BUILTIN_MCP_SERVER_CARD_ROUTE, resolveServerRoute } from './route';

const auth = { authenticateToken: async () => null } as unknown as ServerConfig['auth'];
const mastraWith = (server: ServerConfig) => new Mastra({ logger: false, server });

afterEach(() => {
  vi.unstubAllEnvs();
});

describe('isBuiltinMCPEnabled', () => {
  it('serves under mastra dev, and in production only with server.auth', () => {
    vi.stubEnv('MASTRA_DEV', '');
    expect(isBuiltinMCPEnabled(mastraWith({}))).toBe(false);
    expect(isBuiltinMCPEnabled(mastraWith({ auth }))).toBe(true);
    vi.stubEnv('MASTRA_DEV', 'true');
    expect(isBuiltinMCPEnabled(mastraWith({}))).toBe(true);
    expect(isBuiltinMCPEnabled(mastraWith({ mcp: { enabled: false }, auth }))).toBe(false);
  });

  it('serves without auth when enabled explicitly, warning once', () => {
    vi.stubEnv('MASTRA_DEV', '');
    const mastra = mastraWith({ mcp: { enabled: true } });
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    expect(isBuiltinMCPEnabled(mastra)).toBe(true);
    expect(isBuiltinMCPEnabled(mastra)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });
});

describe('resolveBuiltinMCPPath', () => {
  it('uses server.mcp.path and rejects paths that would shadow the MCP server registry', () => {
    expect(resolveBuiltinMCPPath(mastraWith({}))).toBe('/mcp');
    expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path: '/assistant/mcp/' } }))).toBe('/assistant/mcp');
    expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path: '/mcp/v0/servers' } }))).toBe('/mcp');
    expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path: '/mcp/:serverId/mcp' } }))).toBe('/mcp');
    expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path: 'relative' } }))).toBe('/mcp');
  });

  it('accepts only URL-unreserved characters, so the path is safe to paste into a shell or URL', () => {
    expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path: '/my-app_v1.2/~mcp' } }))).toBe('/my-app_v1.2/~mcp');
    for (const path of [
      '/mcp&readonly=1',
      '/mcp;touch pwned',
      '/$(touch pwned)',
      '/`touch pwned`',
      "/it's",
      '/with space',
      '/mcp#frag',
      '/mcp%20x',
      '/a/../mcp',
      '/./mcp',
    ]) {
      expect(resolveBuiltinMCPPath(mastraWith({ mcp: { path } })), path).toBe('/mcp');
    }
  });
});

describe('getBuiltinMCPTransportOptions', () => {
  it('validates Origin/Host only under mastra dev', () => {
    vi.stubEnv('MASTRA_DEV', '');
    expect(getBuiltinMCPTransportOptions(mastraWith({}))).toBeUndefined();
    vi.stubEnv('MASTRA_DEV', 'true');
    expect(getBuiltinMCPTransportOptions(mastraWith({ host: 'devbox.local' }))).toMatchObject({
      enableDnsRebindingProtection: true,
      allowedHosts: ['localhost', '127.0.0.1', '[::1]', 'devbox.local'],
    });
  });
});

describe('resolveBuiltinMCPConfig isSelected', () => {
  it('matches include/exclude against every name of a primitive (id and registration key)', () => {
    const { isSelected } = resolveBuiltinMCPConfig(
      mastraWith({ mcp: { include: { agents: ['billingAgent', 'support'] }, exclude: { agents: ['support-agent'] } } }),
    );
    expect(isSelected('agents', ['billing-agent', 'billingAgent'])).toBe(true);
    expect(isSelected('agents', ['billing-agent'])).toBe(false);
    // Exclude wins when any name is excluded.
    expect(isSelected('agents', ['support-agent', 'support'])).toBe(false);
    expect(isSelected('workflows', 'anything')).toBe(true);
  });
});

describe('resolveBuiltinMCPConfig studioUrl', () => {
  const studioUrl = (server: ServerConfig) => resolveBuiltinMCPConfig(mastraWith(server)).studioUrl;

  it("defaults to the local Studio under mastra dev, from the server's Studio settings", () => {
    vi.stubEnv('MASTRA_DEV', 'true');
    expect(studioUrl({})).toBe('http://localhost:4111');
    expect(studioUrl({ host: '0.0.0.0', port: 4311, studioBase: '/studio/' })).toBe('http://localhost:4311/studio');
    expect(studioUrl({ host: 'devbox.local', studioProtocol: 'https', studioPort: 443 })).toBe(
      'https://devbox.local:443',
    );
    expect(studioUrl({ studioHost: 'studio.local' })).toBe('http://studio.local:4111');
    expect(studioUrl({ host: '::1' })).toBe('http://[::1]:4111');
    expect(studioUrl({ studioHost: '[::1]' })).toBe('http://[::1]:4111');
    expect(studioUrl({ mcp: { studioUrl: false } })).toBeUndefined();
  });

  it('follows the port and host mastra dev passes in the environment', () => {
    vi.stubEnv('MASTRA_DEV', 'true');
    vi.stubEnv('PORT', '4112');
    vi.stubEnv('MASTRA_HOST', 'devbox.local');
    expect(studioUrl({})).toBe('http://devbox.local:4112');
    expect(studioUrl({ port: 5000, host: 'other.local' })).toBe('http://other.local:5000');
    vi.stubEnv('MASTRA_HOST', '0.0.0.0');
    expect(studioUrl({})).toBe('http://localhost:4112');
  });

  it('normalizes studioBase the way the dev server does', () => {
    vi.stubEnv('MASTRA_DEV', 'true');
    expect(studioUrl({ studioBase: 'studio' })).toBe('http://localhost:4111/studio');
    expect(studioUrl({ studioBase: '//admin//ui/' })).toBe('http://localhost:4111/admin/ui');
    expect(studioUrl({ studioBase: ' / ' })).toBe('http://localhost:4111');
  });

  it('uses https when the dev server serves HTTPS, from server.https or mastra dev --https', () => {
    vi.stubEnv('MASTRA_DEV', 'true');
    const https = { key: Buffer.from('key'), cert: Buffer.from('cert') };
    expect(studioUrl({ https })).toBe('https://localhost:4111');
    expect(studioUrl({ https, studioProtocol: 'http' })).toBe('http://localhost:4111');
    vi.stubEnv('MASTRA_HTTPS_KEY', 'a2V5');
    vi.stubEnv('MASTRA_HTTPS_CERT', 'Y2VydA==');
    expect(studioUrl({})).toBe('https://localhost:4111');
  });

  it('is only set elsewhere when configured', () => {
    vi.stubEnv('MASTRA_DEV', '');
    expect(studioUrl({})).toBeUndefined();
    expect(studioUrl({ mcp: { studioUrl: 'https://studio.example.com/' } })).toBe('https://studio.example.com');
  });
});

describe('resolveServerRoute', () => {
  it('falls back to /mcp when server.mcp.path collides with an existing route, logging an error', () => {
    for (const path of ['/agents', '/agents/some-agent', '/workflows/w/runs/r']) {
      const mastra = mastraWith({ mcp: { path } });
      const error = vi.spyOn(mastra.getLogger(), 'error');
      expect(resolveServerRoute(BUILTIN_MCP_HTTP_ROUTE, mastra, SERVER_ROUTES).path).toBe('/mcp');
      expect(error).toHaveBeenCalledWith(expect.stringContaining('collides with'));
    }
    const custom = mastraWith({ mcp: { path: '/assistant/mcp' } });
    expect(resolveServerRoute(BUILTIN_MCP_HTTP_ROUTE, custom, SERVER_ROUTES).path).toBe('/assistant/mcp');
  });

  it('warns about a user MCP server with the reserved id when routes are registered', () => {
    const mastra = mastraWith({});
    vi.spyOn(mastra, 'getMCPServerById').mockReturnValue({} as any);
    const warn = vi.spyOn(mastra.getLogger(), 'warn');
    resolveServerRoute(BUILTIN_MCP_HTTP_ROUTE, mastra, SERVER_ROUTES);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('reserved for the built-in Mastra MCP server'));
  });
});

const INVALID_CARDS: [NonNullable<ServerMCPCardConfig>, string][] = [
  [{ name: 'Acme' }, 'name'],
  [{ name: 'a/b/c' }, 'name'],
  [{ title: 'x'.repeat(200) }, 'title'],
  [{ title: '' }, 'title'],
  [{ description: 'x'.repeat(101) }, 'description'],
  [{ url: '/api/mcp' }, 'url'],
  [{ url: 'ftp://example.com/mcp' }, 'url'],
  [{ url: '{baseUrl}/mcp' }, 'url'],
  [{ url: 'https://{tenant}.example.com/mcp' }, 'url'],
  [{ url: 'https://?' }, 'url'],
  // Parsed by WHATWG URL, but not RFC 3986 URIs as the schema's `uri` format checks them.
  [{ url: 'https://example.com/a|b' }, 'url'],
  [{ url: 'https://example.com/%zz' }, 'url'],
  [{ url: 'https://example.com/mcp?q=a|b' }, 'url'],
  [{ url: 'https://user:secret@example.com/mcp' }, 'url'],
  [{ url: 'https://example.com/mcp#one#two' }, 'url'],
  [{ url: 'https://a"b.example/mcp' }, 'url'],
  [{ url: 'https://a%7Bb.example/mcp' }, 'url'],
  [{ websiteUrl: 'not a uri' }, 'websiteUrl'],
  [{ websiteUrl: 'example.com' }, 'websiteUrl'],
  [{ websiteUrl: 'https://example.com/a|b' }, 'websiteUrl'],
  [{ websiteUrl: 'https://example.com/#a#b' }, 'websiteUrl'],
  [{ websiteUrl: 'https://a@b@example.com/' }, 'websiteUrl'],
  [{ websiteUrl: 'https://example.com/a[b]' }, 'websiteUrl'],
  [{ title: `${'a'.repeat(100)}😀` }, 'title'],
];

describe('server.mcp.card validation', () => {
  it('rejects an invalid card override when routes are registered, naming the field', () => {
    for (const [card, field] of INVALID_CARDS) {
      const mastra = mastraWith({ auth, mcp: { card } });
      expect(() => resolveServerRoute(BUILTIN_MCP_SERVER_CARD_ROUTE, mastra, SERVER_ROUTES), field).toThrow(
        new RegExp(`server\\.mcp\\.card\\.${field}`),
      );
    }
  });

  it('accepts valid overrides, and ignores the card while it is not served', () => {
    const valid = { name: 'com.example/assistant', title: 'Assistant', url: 'https://api.example.com/api/mcp' };
    expect(() => validateBuiltinMCPCard(mastraWith({ auth, mcp: { card: valid } }))).not.toThrow();
    vi.stubEnv('MASTRA_DEV', '');
    expect(() => validateBuiltinMCPCard(mastraWith({ mcp: { card: { name: 'Acme' } } }))).not.toThrow();
    expect(() =>
      validateBuiltinMCPCard(mastraWith({ auth, mcp: { enabled: false, card: { name: 'Acme' } } })),
    ).not.toThrow();
  });

  it('applies the same rules as @mastra/mcp', async () => {
    const { validateServerCardOptions } = await import('@mastra/mcp');
    const valid = [
      { name: 'com.example/a' },
      { title: 'x'.repeat(100) },
      // 100 code points, 101 UTF-16 code units.
      { title: `${'a'.repeat(99)}😀` },
      { url: 'https://example.com/mcp' },
      { url: 'https://bücher.example/mcp' },
      { url: 'http:example.com/mcp' },
      { url: 'https://example.com/mcp#one%23two' },
      { websiteUrl: 'https://example.com' },
      { websiteUrl: 'http://example.com/docs?a=1#intro' },
      { websiteUrl: 'https://[2001:db8::1]/docs' },
      { websiteUrl: 'https://a%40b@example.com/' },
    ];
    for (const card of [...valid, ...INVALID_CARDS.map(([c]) => c)]) {
      const mcpRejects = (() => {
        try {
          validateServerCardOptions(card);
          return false;
        } catch {
          return true;
        }
      })();
      const serverRejects = (() => {
        try {
          validateBuiltinMCPCard(mastraWith({ auth, mcp: { card } }));
          return false;
        } catch {
          return true;
        }
      })();
      expect(serverRejects, JSON.stringify(card)).toBe(mcpRejects);
    }
  });
});
