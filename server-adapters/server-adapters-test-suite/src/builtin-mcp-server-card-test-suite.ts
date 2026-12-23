import { Mastra } from '@mastra/core/mastra';
import { SimpleAuth } from '@mastra/core/server';
import type { ServerConfig } from '@mastra/core/server';
import { createTool } from '@mastra/core/tools';
import { Ajv2020 } from 'ajv/dist/2020.js';
import addFormats from 'ajv-formats';
import { afterAll, describe, expect, it } from 'vitest';
import { z } from 'zod/v4';
import serverCardSchema from './server-card.schema.json' with { type: 'json' };

export interface BuiltinMCPServerCardTestSuiteConfig {
  suiteName?: string;
  /**
   * Serve the Mastra instance over real HTTP and return its base URL. With `cors`, first install the framework's usual
   * CORS middleware on the app, allowing only `cors.origin` and skipping `cors.skipPath` (the card), as the docs advise.
   */
  startServer: (
    mastra: Mastra,
    options?: { cors?: { origin: string; skipPath: string } },
  ) => Promise<{ url: string; close: () => Promise<void> }>;
  /**
   * The app's CORS middleware answers the card's preflight itself, echoing the requesting origin, because it can't
   * skip a path (Elysia's `@elysiajs/cors`).
   */
  corsPreflightEchoesOrigin?: boolean;
}

const MEDIA_TYPE = 'application/mcp-server-card+json';

// Vendored from modelcontextprotocol/experimental-ext-server-card@28db12c9b4a379489d46e49bf1bd4a991f05c9b7.
const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);
ajv.addSchema(serverCardSchema, 'server-card.schema.json');
const validateCard = ajv.getSchema('server-card.schema.json#/$defs/ServerCard')!;

const echo = createTool({
  id: 'echo',
  description: 'Echoes its input',
  inputSchema: z.object({ text: z.string() }),
  execute: async ({ text }) => ({ echoed: text }),
});

/**
 * The MCP Server Card (SEP-2127) the built-in MCP endpoint serves at `<endpoint>/server-card`: public, schema-valid,
 * following `server.mcp.path`, and carrying the discovery doc's CORS and caching headers.
 */
export function createBuiltinMCPServerCardTestSuite(config: BuiltinMCPServerCardTestSuiteConfig) {
  const { suiteName = 'Built-in MCP Server Card', startServer, corsPreflightEchoesOrigin = false } = config;

  describe(suiteName, () => {
    const running: { close: () => Promise<void> }[] = [];

    afterAll(async () => {
      await Promise.all(running.map(server => server.close()));
    });

    const serve = async (server: ServerConfig, options?: { cors?: { origin: string; skipPath: string } }) => {
      const started = await startServer(new Mastra({ logger: false, tools: { echo }, server }), options);
      running.push(started);
      return started.url;
    };

    const auth = () => new SimpleAuth({ tokens: { secret: { id: 'user-1' } } });

    it('serves a schema-valid card without auth while the MCP endpoint itself requires auth', async () => {
      const url = await serve({ auth: auth() });

      const response = await fetch(`${url}/api/mcp/server-card`, { headers: { accept: MEDIA_TYPE } });
      expect(response.status).toBe(200);
      expect(response.headers.get('content-type')).toBe(MEDIA_TYPE);
      expect(response.headers.get('access-control-allow-origin')).toBe('*');
      expect(response.headers.get('access-control-expose-headers')).toBe('ETag');
      // Derived from the request's Host, so shared caches revalidate it.
      expect(response.headers.get('cache-control')).toBe('no-cache');
      const card = (await response.json()) as { remotes: { supportedProtocolVersions: string[] }[] };
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
      expect(card).toMatchObject({
        name: 'localhost/mastra',
        title: 'Mastra',
        version: '1.0.0',
        remotes: [{ type: 'streamable-http', url: `${url}/api/mcp` }],
      });
      expect(card.remotes[0]!.supportedProtocolVersions).toContain('2026-07-28');
      expect(card.remotes[0]!.supportedProtocolVersions).toContain('2025-11-25');
      // Public metadata only: no tools, even though the server has one.
      expect(JSON.stringify(card)).not.toContain('echo');

      const mcp = await fetch(`${url}/api/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(mcp.status).toBe(401);
    });

    it('answers a matching If-None-Match with 304', async () => {
      const url = await serve({ auth: auth() });
      const first = await fetch(`${url}/api/mcp/server-card`);
      const etag = first.headers.get('etag');
      expect(etag).toMatch(/^"[0-9a-f]+"$/);
      const second = await fetch(`${url}/api/mcp/server-card`, { headers: { 'if-none-match': etag! } });
      expect(second.status).toBe(304);
    });

    it('follows server.mcp.path and applies card overrides, pinning the URL to oauth.resource', async () => {
      const url = await serve({
        auth: auth(),
        mcp: {
          path: '/assistant/mcp',
          serverInfo: { name: 'Assistant', version: '2.0.0' },
          oauth: { resource: 'https://api.example.com/api/assistant/mcp' },
          card: { name: 'com.example/assistant', description: 'Answers questions about Example' },
        },
      });

      expect((await fetch(`${url}/api/mcp/server-card`)).status).toBe(404);
      const response = await fetch(`${url}/api/assistant/mcp/server-card`);
      expect(response.status).toBe(200);
      // Pinned to a public URL, so the card no longer depends on the request.
      expect(response.headers.get('cache-control')).toBe('public, max-age=3600');
      const card = (await response.json()) as { remotes: { supportedProtocolVersions: string[] }[] };
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
      expect(card).toMatchObject({
        name: 'com.example/assistant',
        title: 'Assistant',
        version: '2.0.0',
        description: 'Answers questions about Example',
        remotes: [{ type: 'streamable-http', url: 'https://api.example.com/api/assistant/mcp' }],
      });
    });

    it('serves no card while the endpoint is off or the card is turned off', async () => {
      // Outside dev, the built-in endpoint (and so its card) needs server.auth.
      for (const server of [
        {},
        { auth: auth(), mcp: { card: false as const } },
        { auth: auth(), mcp: { enabled: false } },
      ]) {
        const url = await serve(server);
        expect((await fetch(`${url}/api/mcp/server-card`)).status, JSON.stringify(server.mcp)).toBe(404);
      }
    });

    it('answers its own CORS preflight, which a browser sends when a script sets If-None-Match', async () => {
      const url = await serve({ auth: auth() });
      const preflight = await fetch(`${url}/api/mcp/server-card`, {
        method: 'OPTIONS',
        headers: {
          origin: 'https://registry.example',
          'access-control-request-method': 'GET',
          'access-control-request-headers': 'if-none-match',
        },
      });
      expect(preflight.status).toBe(204);
      expect(preflight.headers.get('access-control-allow-origin')).toBe('*');
      expect(preflight.headers.get('access-control-allow-methods')).toBe('GET');
      expect(preflight.headers.get('access-control-allow-headers')).toBe('Content-Type, If-None-Match');
      expect((await fetch(`${url}/api/mcp/server-card`, { method: 'POST' })).status).toBe(405);
    });

    it("answers cross-origin requests with exactly one wildcard origin while the app's CORS allows one origin", async () => {
      const url = await serve(
        { auth: auth() },
        { cors: { origin: 'https://app.example', skipPath: '/api/mcp/server-card' } },
      );
      const origin = 'https://registry.example';

      const get = await fetch(`${url}/api/mcp/server-card`, { headers: { origin } });
      expect(get.status).toBe(200);
      // A second header value would be joined into this one ("*, https://app.example").
      expect(get.headers.get('access-control-allow-origin')).toBe('*');
      expect(get.headers.get('access-control-expose-headers')).toBe('ETag');

      const preflight = await fetch(`${url}/api/mcp/server-card`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'GET', 'access-control-request-headers': 'if-none-match' },
      });
      expect(preflight.status).toBeGreaterThanOrEqual(200);
      expect(preflight.status).toBeLessThan(300);
      expect(preflight.headers.get('access-control-allow-origin')).toBe(corsPreflightEchoesOrigin ? origin : '*');
      expect(preflight.headers.get('access-control-allow-methods')).toContain('GET');
      expect(preflight.headers.get('access-control-allow-headers')?.toLowerCase()).toContain('if-none-match');

      // The app's CORS still governs every other route.
      const other = await fetch(`${url}/api/mcp`, {
        method: 'OPTIONS',
        headers: { origin, 'access-control-request-method': 'POST' },
      });
      expect(other.headers.get('access-control-allow-origin')).not.toBe('*');
    });

    it('lists only protocol versions the MCP endpoint negotiates', async () => {
      const url = await serve({ auth: auth() });
      const card = (await (await fetch(`${url}/api/mcp/server-card`)).json()) as {
        remotes: { supportedProtocolVersions: string[] }[];
      };
      const headers = {
        authorization: 'Bearer secret',
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
      };
      for (const version of card.remotes[0]!.supportedProtocolVersions) {
        const _meta = {
          'io.modelcontextprotocol/protocolVersion': version,
          'io.modelcontextprotocol/clientCapabilities': {},
          'io.modelcontextprotocol/clientInfo': { name: 'card-test', version: '1.0.0' },
        };
        const modern = version >= '2026';
        const response = await fetch(`${url}/api/mcp`, {
          method: 'POST',
          headers: modern ? { ...headers, 'mcp-protocol-version': version, 'mcp-method': 'server/discover' } : headers,
          body: JSON.stringify(
            modern
              ? { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta } }
              : {
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'initialize',
                  params: {
                    protocolVersion: version,
                    capabilities: {},
                    clientInfo: { name: 'card-test', version: '1.0.0' },
                  },
                },
          ),
        });
        expect(response.status, version).toBe(200);
        const text = await response.text();
        expect(text, version).toContain(
          modern ? `"supportedVersions":["${version}"` : `"protocolVersion":"${version}"`,
        );
      }
    });

    it('derives the name from a pinned card.url without a name override', async () => {
      const url = await serve({ auth: auth(), mcp: { card: { url: 'https://mcp.example.com/api/mcp' } } });
      const response = await fetch(`${url}/api/mcp/server-card`);
      expect(response.status).toBe(200);
      const card = await response.json();
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
      expect(card).toMatchObject({
        name: 'com.example.mcp/mastra',
        remotes: [{ type: 'streamable-http', url: 'https://mcp.example.com/api/mcp' }],
      });
    });

    it('emits a pinned card.url normalized, as a schema-valid uri', async () => {
      const url = await serve({ auth: auth(), mcp: { card: { url: 'https://bücher.example/api/mcp' } } });
      const card = await (await fetch(`${url}/api/mcp/server-card`)).json();
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
      expect(card).toMatchObject({ remotes: [{ url: 'https://xn--bcher-kva.example/api/mcp' }] });
    });

    it('fails to start with a templated, hostless or non-RFC 3986 card.url', async () => {
      for (const cardUrl of [
        '{baseUrl}/mcp',
        'https://{tenant}.example.com/mcp',
        'https://?',
        'https://example.com/a|b',
        'https://example.com/%zz',
        'https://example.com/mcp#one#two',
        'https://a%7Bb.example/mcp',
      ]) {
        await expect(serve({ auth: auth(), mcp: { card: { url: cardUrl } } }), cardUrl).rejects.toThrow(
          /server\.mcp\.card\.url/,
        );
      }
    });

    it('falls back from a whitespace-only serverInfo.title instead of failing the card', async () => {
      const url = await serve({ auth: auth(), mcp: { serverInfo: { name: 'Assistant', title: '   ' } } });
      const response = await fetch(`${url}/api/mcp/server-card`);
      expect(response.status).toBe(200);
      const card = (await response.json()) as { title?: string };
      expect(validateCard(card), JSON.stringify(validateCard.errors)).toBe(true);
      expect(card.title).toBe('Assistant');
    });

    it('fails to start with an invalid card override', async () => {
      await expect(serve({ auth: auth(), mcp: { card: { name: 'Acme' } } })).rejects.toThrow(
        /server\.mcp\.card\.name "Acme"/,
      );
      await expect(serve({ auth: auth(), mcp: { card: { websiteUrl: 'not a uri' } } })).rejects.toThrow(
        /server\.mcp\.card\.websiteUrl/,
      );
    });
  });
}
