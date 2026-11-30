import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterEach, describe, expect, it } from 'vitest';
import { serveHTTP } from './__tests__/harness.mock';
import type { ServedHTTP } from './__tests__/harness.mock';
import { MCPServer } from './server';
import {
  SERVER_CARD_MEDIA_TYPE,
  SERVER_CARD_SCHEMA_URL,
  createServerCard,
  defaultServerCardName,
  serverCardResponse,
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
  });

  it('derives a reverse-DNS name from the endpoint host', () => {
    expect(defaultServerCardName('https://mcp.example.com/mcp', 'weather')).toBe('com.example.mcp/weather');
    expect(defaultServerCardName('http://localhost:4111/api/mcp', 'mastra')).toBe('localhost/mastra');
    expect(defaultServerCardName('http://127.0.0.1:4111/mcp', 'my server')).toBe('127.0.0.1/my-server');
    expect(defaultServerCardName('http://[::1]:4111/mcp', 'x')).toBe('localhost/x');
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
      name: 'localhost/weather',
      version: '2.3.0',
      description: 'Forecasts and alerts for any city',
      title: 'Weather',
      websiteUrl: 'https://weather.example.com',
      repository: { url: 'https://github.com/example/weather', source: 'github' },
      icons: [{ src: 'https://weather.example.com/icon.png', mimeType: 'image/png', sizes: ['48x48'] }],
      remotes: [{ type: 'streamable-http', url: 'http://localhost/mcp', supportedProtocolVersions: ['2026-07-28'] }],
    });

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

  it('rejects invalid overrides at construction', () => {
    expect(
      () => new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: { name: 'weather' } }),
    ).toThrow(/reverse-DNS/);
    expect(
      () => new MCPServer({ name: 'Weather', version: '1.0.0', tools: {}, serverCard: { url: 'mcp.example.com' } }),
    ).toThrow(/absolute http/);
  });
});
