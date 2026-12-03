import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { serveHTTP } from './__tests__/harness.mock';
import type { ServedHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
  createServerCard,
  defaultServerCardName,
  isServerCardEndpointUrl,
  isServerCardWebsiteUrl,
  serverCardResponse,
  toServerCardText,
  validateServerCardOptions,
} from './server-card';

const FIXTURES = join(import.meta.dirname, '__fixtures__/server-card');

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(JSON.parse(readFileSync(join(FIXTURES, 'schema.json'), 'utf-8')), 'schema.json');
const validateCard = ajv.getSchema('schema.json#/$defs/ServerCard')!;

function expectValidCard(card: unknown) {
  const valid = validateCard(card);
  expect(validateCard.errors ?? []).toEqual([]);
  expect(valid).toBe(true);
}

const examples = (kind: 'valid' | 'invalid') =>
  readdirSync(join(FIXTURES, kind)).map(file => [
    file,
    JSON.parse(readFileSync(join(FIXTURES, kind, file), 'utf-8')) as Record<string, unknown>,
  ]);

describe('Server Card schema fixtures', () => {
  // Proves the vendored schema and validator are wired correctly before trusting them on our own cards.
  it.each(examples('valid'))('accepts the extension example %s', (_file, card) => {
    expectValidCard(card);
  });

  it.each(examples('invalid'))('rejects the extension example %s', (_file, card) => {
    expect(validateCard(card)).toBe(false);
  });
});

describe('createServerCard', () => {
  it('builds a schema-valid card and round-trips every extension example', () => {
    for (const [, example] of examples('valid')) {
      const { $schema: _schema, ...input } = example as unknown as Parameters<typeof createServerCard>[0] & {
        $schema: string;
      };
      const card = createServerCard(input);
      expectValidCard(card);
      expect(card).toEqual(example);
    }
  });

  it('rejects names, titles and descriptions the schema rejects', () => {
    const base = { name: 'com.example/weather', version: '1.0.0', description: 'Weather' };
    expect(() => createServerCard({ ...base, name: 'weather' })).toThrow(/reverse-DNS/);
    expect(() => createServerCard({ ...base, name: 'a/b/c' })).toThrow(/reverse-DNS/);
    expect(() => createServerCard({ ...base, description: '' })).toThrow(/description/);
    expect(() => createServerCard({ ...base, title: 'x'.repeat(101) })).toThrow(/title/);
    // Limits count Unicode code points, as JSON Schema does, not UTF-16 code units.
    const emojiTitle = `${'a'.repeat(99)}😀`;
    expect(emojiTitle).toHaveLength(101);
    expectValidCard(createServerCard({ ...base, title: emojiTitle }));
    expect(() => createServerCard({ ...base, title: `${emojiTitle}😀` })).toThrow(/title/);
    expect(() => validateServerCardOptions({ title: emojiTitle })).not.toThrow();
  });

  it('shortens metadata text by code points and skips blank candidates', () => {
    expect(toServerCardText('x'.repeat(300))).toBe(`${'x'.repeat(99)}…`);
    const split = toServerCardText(`${'a'.repeat(98)}😀xx`)!;
    expect(split).toBe(`${'a'.repeat(98)}😀…`);
    expect(Array.from(split)).toHaveLength(100);
    expect(split.isWellFormed()).toBe(true);
    expect(toServerCardText('   ', '\n\t', ' Weather  Server ')).toBe('Weather Server');
    expect(toServerCardText('   ', undefined)).toBeUndefined();
  });

  it('accepts only concrete http(s) endpoint URLs as the pinned url', () => {
    for (const url of ['https://mcp.example.com/mcp', 'http://localhost:4111/api/mcp']) {
      expect(isServerCardEndpointUrl(url), url).toBe(true);
    }
    for (const url of [
      '{baseUrl}/mcp',
      'https://{tenant}.example.com/mcp',
      'https://?',
      'https://',
      '/mcp',
      'ftp://x.example/mcp',
    ]) {
      expect(isServerCardEndpointUrl(url), url).toBe(false);
      expect(() => validateServerCardOptions({ url }), url).toThrow(/absolute http\(s\) URL/);
    }
  });

  it('emits every accepted pinned url as a schema-valid uri, and rejects what the schema would', () => {
    // WHATWG URL parses all of these; the schema's RFC 3986 `uri` format would reject them once emitted.
    for (const url of [
      'https://example.com/a|b',
      'https://example.com/%zz',
      'https://example.com/a[b]',
      'https://example.com/mcp?q=a|b',
      'https://user:secret@example.com/mcp',
      // WHATWG URL keeps these in a host (and decodes `%7B` into one), but RFC 3986 doesn't allow them there.
      'https://a"b.example/mcp',
      'https://a`b.example/mcp',
      'https://a%7Bb.example/mcp',
      'https://a%7Db.example/mcp',
    ]) {
      expect(isServerCardEndpointUrl(url), url).toBe(false);
      expect(() => validateServerCardOptions({ url }), url).toThrow(/absolute http\(s\) URL/);
    }
    // Node versions percent-encode different characters (Node 24 encodes `^` in paths, Node 22 doesn't), so for
    // these only the invariant is fixed: a url is either rejected, or emitted as a schema-valid uri.
    for (const url of ['https://example.com/a^b', 'https://example.com/a`b', 'https://example.com/a{b']) {
      if (!isServerCardEndpointUrl(url)) continue;
      expectValidCard(
        new MCPServer({
          id: 'weather',
          name: 'Weather',
          version: '1.0.0',
          tools: {},
          serverCard: { url },
        }).getServerCard({ url: 'http://localhost/mcp' }),
      );
    }
    // Accepted, and emitted normalized: these raw strings aren't schema-valid URIs, their normalized forms are.
    const normalized: Record<string, string> = {
      'https://bücher.example/mcp': 'https://xn--bcher-kva.example/mcp',
      'https://example.com/é/mcp': 'https://example.com/%C3%A9/mcp',
      'https://example.com/a"b': 'https://example.com/a%22b',
      'http:example.com/mcp': 'http://example.com/mcp',
      'HTTPS://EXAMPLE.COM/mcp': 'https://example.com/mcp',
      'https://mcp.example.com/mcp': 'https://mcp.example.com/mcp',
    };
    for (const [url, expected] of Object.entries(normalized)) {
      const card = new MCPServer({
        id: 'weather',
        name: 'Weather',
        version: '1.0.0',
        tools: {},
        serverCard: { url },
      }).getServerCard({ url: 'http://localhost/mcp' });
      expect(card.remotes?.[0]?.url, url).toBe(expected);
      expectValidCard(card);
    }
  });

  it('keeps a default name within the schema limit for long ids and hosts', () => {
    const longId = 'tool-server-'.repeat(30);
    const name = defaultServerCardName('https://mcp.example.com/mcp', longId);
    expect(name.length).toBeLessThanOrEqual(200);
    expect(name.startsWith('com.example.mcp/tool-server-')).toBe(true);
    // Two long ids sharing a 180-character prefix still get different names.
    expect(defaultServerCardName('https://mcp.example.com/mcp', `${longId}a`)).not.toBe(name);
    const longHost = `https://${'a'.repeat(63)}.${'b'.repeat(63)}.${'c'.repeat(63)}.example/mcp`;
    expect(defaultServerCardName(longHost, longId).length).toBeLessThanOrEqual(200);
    expect(defaultServerCardName('https://mcp.example.com/mcp', 'weather')).toBe('com.example.mcp/weather');
  });

  it('rejects a pinned url whose fragment holds a second literal #, but not an encoded one', () => {
    expect(isServerCardEndpointUrl('https://example.com/mcp#one#two')).toBe(false);
    expect(() => validateServerCardOptions({ url: 'https://example.com/mcp#one#two' })).toThrow(
      /absolute http\(s\) URL/,
    );
    expect(isServerCardEndpointUrl('https://example.com/mcp#one%23two')).toBe(true);
    expectValidCard(
      new MCPServer({
        id: 'weather',
        name: 'Weather',
        version: '1.0.0',
        tools: {},
        serverCard: { url: 'https://example.com/mcp#one%23two' },
      }).getServerCard({ url: 'http://localhost/mcp' }),
    );
  });

  it('accepts only websiteUrl values the schema accepts, and rejects bad overrides', () => {
    const validateUri = ajv.compile({ type: 'string', format: 'uri' });
    const accepted = [
      'https://example.com',
      'http://example.com/docs?a=1#intro',
      'https://example.com/a%20b',
      'https://[2001:db8::1]/docs',
      'http://[::1]:4111/',
      'https://a%40b@example.com/',
      'https://user:pass@example.com:8443/docs',
    ];
    const rejected = [
      'not a uri',
      'example.com',
      '/docs',
      'https://',
      'https://example.com/a b',
      'https://example.com/a|b',
      'https://example.com/%zz',
      'https://example.com/#a#b',
      'https://a@b@example.com/',
      'https://example.com/a[b]',
      'https://[not-ipv6]/docs',
      'https://example.com:80a/',
      'https://example.com/é',
      'mailto:team@example.com',
    ];
    for (const url of accepted) {
      expect(isServerCardWebsiteUrl(url), url).toBe(true);
      expect(validateUri(url), url).toBe(true);
      expect(() => validateServerCardOptions({ websiteUrl: url }), url).not.toThrow();
    }
    for (const url of rejected) {
      expect(isServerCardWebsiteUrl(url), url).toBe(false);
      expect(() => validateServerCardOptions({ websiteUrl: url }), url).toThrow(/websiteUrl/);
      expect(
        () => new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: { websiteUrl: url } }),
        url,
      ).toThrow(/websiteUrl/);
    }
  });

  it("leaves out the server's own websiteUrl when the schema would reject it", () => {
    const card = new MCPServer({
      id: 'weather',
      name: 'Weather',
      version: '1.0.0',
      tools: {},
      websiteUrl: 'not a uri',
      serverCard: true,
    }).getServerCard({ url: 'https://mcp.example.com/mcp' });
    expect(card.websiteUrl).toBeUndefined();
    expectValidCard(card);
  });

  it('keeps the full derived name whenever it fits, even for a host over 100 characters', () => {
    const host = `${'a'.repeat(63)}.${'b'.repeat(63)}.example`;
    const name = defaultServerCardName(`https://${host}/mcp`, 'weather');
    expect(name).toBe(`example.${'b'.repeat(63)}.${'a'.repeat(63)}/weather`);
    expect(name.length).toBeGreaterThan(101);
  });

  it('gives distinct long hosts distinct names for the same id', () => {
    // Reversed, both hosts share their first 100+ characters and differ only in the leftmost label.
    const shared = `${'b'.repeat(63)}.${'c'.repeat(63)}.example`;
    const id = 'tool-server-'.repeat(8);
    const first = defaultServerCardName(`https://one.${shared}/mcp`, id);
    const second = defaultServerCardName(`https://two.${shared}/mcp`, id);
    expect(first.length).toBeLessThanOrEqual(200);
    expect(second.length).toBeLessThanOrEqual(200);
    expect(first).not.toBe(second);
    // Stable: the same endpoint always gets the same name.
    expect(defaultServerCardName(`https://one.${shared}/mcp`, id)).toBe(first);
  });

  it('serves a schema-valid card for an MCPServer with a long id and no reverse-DNS name', () => {
    const card = new MCPServer({
      id: 'x'.repeat(250),
      name: 'Weather',
      version: '1.0.0',
      tools: {},
      serverCard: true,
    }).getServerCard({ url: 'https://mcp.example.com/mcp' });
    expectValidCard(card);
  });

  it('derives a reverse-DNS name from the endpoint host', () => {
    expect(defaultServerCardName('https://mcp.example.com/mcp', 'weather')).toBe('com.example.mcp/weather');
    expect(defaultServerCardName('http://localhost:4111/api/mcp', 'mastra')).toBe('localhost/mastra');
    expect(defaultServerCardName('http://127.0.0.1:4111/mcp', 'my server')).toBe('127.0.0.1/my-server');
    expect(defaultServerCardName('http://[::1]:4111/mcp', 'x')).toBe('localhost/x');
    expect(defaultServerCardName('http://my_host:4111/mcp', 'x')).toBe('my-host/x');
  });
});

describe('serverCardResponse', () => {
  const card = createServerCard({ name: 'com.example/weather', version: '1.0.0', description: 'Weather' });

  it('answers GET with the card, media type, CORS and cache headers', async () => {
    const response = await serverCardResponse(card, new Request('https://example.com/mcp/server-card'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    expect(response.headers.get('access-control-allow-methods')).toBe('GET');
    expect(response.headers.get('access-control-allow-headers')).toBe('Content-Type, If-None-Match');
    expect(response.headers.get('access-control-expose-headers')).toBe('ETag');
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    expect(response.headers.get('etag')).toMatch(/^"[0-9a-f]{32}"$/);
    expect(await response.json()).toEqual(card);
  });

  it('answers a matching If-None-Match with 304 and no body', async () => {
    const first = await serverCardResponse(card, new Request('https://example.com/mcp/server-card'));
    const etag = first.headers.get('etag')!;
    const second = await serverCardResponse(
      card,
      new Request('https://example.com/mcp/server-card', { headers: { 'if-none-match': `"other", W/${etag}` } }),
    );
    expect(second.status).toBe(304);
    expect(second.headers.get('etag')).toBe(etag);
    expect(await second.text()).toBe('');
  });

  it('answers a CORS preflight and refuses writes', async () => {
    const preflight = await serverCardResponse(
      card,
      new Request('https://example.com/mcp/server-card', { method: 'OPTIONS' }),
    );
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type, If-None-Match');
    const post = await serverCardResponse(
      card,
      new Request('https://example.com/mcp/server-card', { method: 'POST', body: '{}' }),
    );
    expect(post.status).toBe(405);
    expect(post.headers.get('allow')).toBe('GET, HEAD, OPTIONS');
  });
});

describe('MCPServer serverCard', () => {
  let served: ServedHTTP | undefined;
  afterEach(async () => {
    await served?.close();
    served = undefined;
  });

  const cardUrl = (url: URL) => new URL(`${url.pathname}/server-card`, url);

  it('does not serve a card unless configured', async () => {
    served = await serveHTTP(new MCPServer({ name: 'Weather', version: '1.0.0', tools: {} }));
    const response = await fetch(cardUrl(served.url));
    expect(response.status).toBe(404);
  });

  it('serves a schema-valid card derived from the server over real HTTP', async () => {
    served = await serveHTTP(
      new MCPServer({
        id: 'weather',
        name: 'Weather',
        version: '2.3.0',
        description: 'Forecasts and alerts for any city',
        websiteUrl: 'https://weather.example.com',
        repository: { url: 'https://github.com/example/weather', source: 'github', id: '' },
        icons: [{ src: 'https://weather.example.com/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
        tools: {},
        serverCard: true,
      }),
    );
    const response = await fetch(cardUrl(served.url), { headers: { accept: SERVER_CARD_MEDIA_TYPE } });
    expect(response.status).toBe(200);
    expect(response.headers.get('content-type')).toBe(SERVER_CARD_MEDIA_TYPE);
    expect(response.headers.get('access-control-allow-origin')).toBe('*');
    // Derived from the request's Host, so shared caches must revalidate it.
    expect(response.headers.get('cache-control')).toBe('no-cache');
    const card = await response.json();
    expectValidCard(card);
    expect(card).toEqual({
      $schema: SERVER_CARD_SCHEMA_URL,
      name: '127.0.0.1/weather',
      version: '2.3.0',
      description: 'Forecasts and alerts for any city',
      title: 'Weather',
      websiteUrl: 'https://weather.example.com',
      repository: { url: 'https://github.com/example/weather', source: 'github' },
      icons: [{ src: 'https://weather.example.com/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
      remotes: [{ type: 'streamable-http', url: served.url.href, supportedProtocolVersions: ['2026-07-28'] }],
    });
    // The advertised endpoint is the one actually serving this card.
    expect(card.remotes[0].url).toBe(served.url.href);

    const revalidated = await fetch(cardUrl(served.url), {
      headers: { 'if-none-match': response.headers.get('etag')! },
    });
    expect(revalidated.status).toBe(304);
  });

  it('applies overrides, lists 2025-era versions under legacy stateless, and never lists tools', async () => {
    const server = new MCPServer({
      name: 'com.example/weather',
      version: '1.0.0',
      description: 'x'.repeat(300),
      tools: {},
      legacy: 'stateless',
      serverCard: { title: 'Weather', url: 'https://mcp.example.com/mcp' },
    });
    served = await serveHTTP(server);
    const response = await fetch(cardUrl(served.url));
    // A pinned URL makes the card independent of the request, so it can be cached publicly.
    expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
    const card = await response.json();
    expectValidCard(card);
    expect(card.name).toBe('com.example/weather');
    expect(card.title).toBe('Weather');
    expect(card.description).toHaveLength(100);
    expect(card.remotes).toEqual([
      {
        type: 'streamable-http',
        url: 'https://mcp.example.com/mcp',
        supportedProtocolVersions: ['2026-07-28', '2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05', '2024-10-07'],
      },
    ]);
    expect(Object.keys(card)).not.toContain('tools');
    expect(server.getServerCard({ url: 'https://ignored.example.com/mcp' })).toEqual(card);
  });

  it('derives the name from a pinned url without a name override, and rejects a templated url', async () => {
    served = await serveHTTP(
      new MCPServer({
        id: 'weather',
        name: 'Weather',
        version: '1.0.0',
        tools: {},
        serverCard: { url: 'https://mcp.example.com/mcp' },
      }),
    );
    const card = await (await fetch(cardUrl(served.url))).json();
    expectValidCard(card);
    expect(card.name).toBe('com.example.mcp/weather');
    expect(card.remotes[0].url).toBe('https://mcp.example.com/mcp');
    for (const url of ['{baseUrl}/mcp', 'https://{tenant}.example.com/mcp', 'https://?']) {
      expect(
        () => new MCPServer({ id: 'weather', name: 'Weather', version: '1.0.0', tools: {}, serverCard: { url } }),
        url,
      ).toThrow(/absolute http\(s\) URL/);
    }
  });

  it('falls back from whitespace-only inherited metadata instead of failing the card', async () => {
    served = await serveHTTP(
      new MCPServer({
        id: 'weather',
        name: 'Weather',
        title: '   ',
        description: ' \n\t ',
        version: '1.0.0',
        tools: {},
        serverCard: true,
      }),
    );
    const response = await fetch(cardUrl(served.url));
    expect(response.status).toBe(200);
    const card = await response.json();
    expectValidCard(card);
    expect(card.title).toBe('Weather');
    expect(card.description).toBe('Weather MCP server');

    // A blank name leaves nothing to inherit a title from, so the optional title is omitted.
    const blank = new MCPServer({ id: 'weather', name: '  ', version: '1.0.0', tools: {}, serverCard: true });
    const blankCard = blank.getServerCard({ url: 'https://mcp.example.com/mcp' });
    expectValidCard(blankCard);
    expect(blankCard).not.toHaveProperty('title');
    expect(blankCard.description).toBe('MCP server');
  });

  it('answers a card request that fails with a 500 instead of rejecting', async () => {
    const server = new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: true });
    vi.spyOn(server, 'getServerCard').mockImplementation(() => {
      throw new Error('boom');
    });
    served = await serveHTTP(server);
    const response = await fetch(cardUrl(served.url));
    expect(response.status).toBe(500);
  });

  it('rejects invalid overrides at construction', () => {
    expect(
      () => new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: { name: 'weather' } }),
    ).toThrow(/reverse-DNS/);
    expect(
      () => new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: { url: 'mcp.example.com' } }),
    ).toThrow(/absolute http/);
  });
});
