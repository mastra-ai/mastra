/**
 * Unit tests for Mastra Studio "studioBase" functionality
 *
 * Tests the server.studioBase configuration option which allows mounting the Mastra Studio at a custom base path (e.g., /admin, /studio) instead of root (/).
 */

import { readFile } from 'node:fs/promises';
import type { Mastra } from '@mastra/core/mastra';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createHonoServer } from '../index';

// Mock dependencies
vi.mock('fs/promises', () => ({
  readFile: vi.fn(),
}));

vi.mock('@hono/node-server/serve-static', () => ({
  serveStatic: vi.fn(() => async (ctx: any) => ctx.notFound()),
}));

vi.mock('@hono/swagger-ui', () => ({
  swaggerUI: vi.fn(() => vi.fn()),
}));

vi.mock('@mastra/server/a2a/store', () => ({
  InMemoryTaskStore: vi.fn(),
}));

vi.mock('../handlers/mcp', () => ({
  MCP_ROUTES: [],
  getMcpServerMessageHandler: vi.fn(),
  getMcpServerSseHandler: vi.fn(),
}));

vi.mock('../handlers/auth', () => ({
  authenticationMiddleware: vi.fn((c, next) => next()),
  authorizationMiddleware: vi.fn((c, next) => next()),
}));

vi.mock('../handlers/error', () => ({
  errorHandler: vi.fn(),
}));

vi.mock('../handlers/health', () => ({
  healthHandler: vi.fn(c => c.json({ status: 'ok' })),
}));

vi.mock('../handlers/client', () => ({
  handleClientsRefreshRequest: vi.fn(() => new Response(JSON.stringify({ refresh: true }))),
  getTriggerClientsRefreshPayload: vi.fn(() => ({ triggered: true })),
  isHotReloadDisabled: vi.fn(() => false),
}));

vi.mock('../handlers/restart-active-runs', () => ({
  restartAllActiveWorkflowRunsHandler: vi.fn(ctx => ctx.json({ restarted: true })),
}));

vi.mock('../welcome', () => ({
  welcomeHtml: () => '<html><body>Welcome to Mastra</body></html>',
}));

describe('Mastra Studio "studioBase" functionality', () => {
  let mockMastra: Mastra;
  // Mock HTML that matches the real studio structure with <base> tag and relative paths
  const mockIndexHtml = `<!DOCTYPE html>
<html>
<head>
  <base href="%%MASTRA_STUDIO_BASE_PATH%%/" />
  <link rel="icon" href="./mastra.svg">
  <script type="module" crossorigin src="./assets/index-abc123.js"></script>
  <link rel="stylesheet" crossorigin href="./assets/style-xyz789.css">
</head>
<body>
  <script>
    window.MASTRA_TELEMETRY_DISABLED = '%%MASTRA_TELEMETRY_DISABLED%%';
    window.MASTRA_SERVER_HOST = '%%MASTRA_SERVER_HOST%%';
    window.MASTRA_SERVER_PORT = '%%MASTRA_SERVER_PORT%%';
    window.MASTRA_HIDE_CLOUD_CTA = '%%MASTRA_HIDE_CLOUD_CTA%%';
    window.MASTRA_TEMPLATES = '%%MASTRA_TEMPLATES%%';
    window.MASTRA_STUDIO_BASE_PATH = '%%MASTRA_STUDIO_BASE_PATH%%';
    window.MASTRA_SERVER_PROTOCOL = '%%MASTRA_SERVER_PROTOCOL%%';
    window.MASTRA_CLOUD_API_ENDPOINT = '%%MASTRA_CLOUD_API_ENDPOINT%%';
    window.MASTRA_EXPERIMENTAL_FEATURES = '%%MASTRA_EXPERIMENTAL_FEATURES%%';
    window.MASTRA_REQUEST_CONTEXT_PRESETS = '%%MASTRA_REQUEST_CONTEXT_PRESETS%%';
    window.MASTRA_AGENT_SIGNALS = '%%MASTRA_AGENT_SIGNALS%%';
  </script>
</body>
</html>`;

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(readFile).mockResolvedValue(mockIndexHtml);

    mockMastra = {
      getServer: vi.fn(() => ({})),
      getStudio: vi.fn(() => undefined),
      getServerMiddleware: vi.fn(() => []),
      getLogger: vi.fn(() => ({
        info: vi.fn(),
        error: vi.fn(),
        warn: vi.fn(),
        debug: vi.fn(),
      })),
      startWorkers: vi.fn(),
      listAgents: vi.fn(() => []),
      setMastraServer: vi.fn(),
    } as unknown as Mastra;
  });

  describe('studioBase normalization', () => {
    it.each([
      { studioBase: '/', requestPath: '/__hot-reload-status', desc: 'root studioBase path' },
      { studioBase: '', requestPath: '/__hot-reload-status', desc: 'empty string studioBase path' },
      { studioBase: undefined, requestPath: '/__hot-reload-status', desc: 'undefined studioBase' },
    ])('should handle $desc', async ({ studioBase, requestPath }) => {
      vi.mocked(mockMastra.getServer).mockReturnValue(studioBase !== undefined ? { studioBase } : {});
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request(requestPath);
      expect(response.status).toBe(200);
    });

    it.each([
      { studioBase: '/admin', desc: 'with leading slash' },
      { studioBase: 'admin', desc: 'without leading slash' },
      { studioBase: '/admin/', desc: 'with trailing slash' },
      { studioBase: '//admin//', desc: 'with multiple slashes' },
    ])('should normalize custom studioBase path $desc', async ({ studioBase }) => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/admin/__hot-reload-status');
      expect(response.status).toBe(200);
    });

    it('should handle nested studioBase paths', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/api/v1' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/api/v1/__hot-reload-status');
      expect(response.status).toBe(200);
    });
  });

  describe('studio route prefixing', () => {
    it.each([
      { route: '/studio/refresh-events', method: 'GET' },
      { route: '/studio/__refresh', method: 'POST' },
      { route: '/studio/__hot-reload-status', method: 'GET' },
    ])('should prefix $route with studioBase path', async ({ route, method }) => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request(route, { method });
      expect(response.status).toBe(200);
    });

    it('should return response data from __hot-reload-status', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/studio/__hot-reload-status');
      const data = await response.json();
      expect(data).toHaveProperty('disabled');
      expect(data).toHaveProperty('timestamp');
    });

    it('should not register studio routes when studio is disabled', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: false });

      const response = await app.request('/studio/__hot-reload-status');
      expect([200, 404]).toContain(response.status);
    });
  });

  describe('HTML placeholder replacement', () => {
    it('should not rewrite asset paths for root studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      // Base tag should have empty base path, and relative paths should remain unchanged
      expect(html).toContain('<base href="/" />');
      expect(html).toContain('href="./mastra.svg"');
      expect(html).toContain('src="./assets/index-abc123.js"');
      expect(html).toContain('href="./assets/style-xyz789.css"');
    });

    it('should set base href for custom base path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 3000, host: 'example.com' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/admin');
      const html = await response.text();

      // The <base> tag should be set to the base path so relative URLs resolve correctly
      expect(html).toContain('<base href="/admin/" />');
      // Relative paths remain unchanged - browser resolves them via base tag
      expect(html).toContain('href="./mastra.svg"');
      expect(html).toContain('src="./assets/index-abc123.js"');
      // Base path should also be available via JavaScript
      expect(html).toContain("window.MASTRA_STUDIO_BASE_PATH = '/admin'");
    });

    it('should inject studioBase path into MASTRA_STUDIO_BASE_PATH JavaScript variable', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/custom-path', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/custom-path');
      const html = await response.text();

      expect(html).toContain('<base href="/custom-path/" />');
      expect(html).toContain("window.MASTRA_STUDIO_BASE_PATH = '/custom-path'");
    });

    it('should replace server configuration placeholders', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio', port: 5000, host: 'api.example.com' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/studio');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_HOST = 'api.example.com'");
      expect(html).toContain("window.MASTRA_SERVER_PORT = '5000'");
    });

    it('should use default port 4111 when server port is not set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/admin');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_PORT = '4111'");
    });

    it('should use studioHost for MASTRA_SERVER_HOST when set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 4111,
        host: '0.0.0.0',
        studioHost: 'my-app.run.app',
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      // Studio should see the public host, not the bind address
      expect(html).toContain("window.MASTRA_SERVER_HOST = 'my-app.run.app'");
      expect(html).not.toContain("window.MASTRA_SERVER_HOST = '0.0.0.0'");
    });

    it('should fall back to host when studioHost is not set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 4111,
        host: 'api.example.com',
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_HOST = 'api.example.com'");
    });

    it('should use studioProtocol for MASTRA_SERVER_PROTOCOL when set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 4111,
        host: '0.0.0.0',
        studioHost: 'my-app.run.app',
        studioProtocol: 'https',
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_PROTOCOL = 'https'");
      expect(html).toContain("window.MASTRA_SERVER_HOST = 'my-app.run.app'");
    });

    it('should fall back to auto-detected protocol when studioProtocol is not set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 4111,
        host: 'localhost',
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      // No HTTPS config, so protocol should be 'http'
      expect(html).toContain("window.MASTRA_SERVER_PROTOCOL = 'http'");
    });

    it('should use studioPort for MASTRA_SERVER_PORT when set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 8080,
        host: '0.0.0.0',
        studioHost: 'my-app.run.app',
        studioProtocol: 'https',
        studioPort: 443,
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_PORT = '443'");
      expect(html).not.toContain("window.MASTRA_SERVER_PORT = '8080'");
    });

    it('should fall back to port when studioPort is not set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({
        studioBase: '/',
        port: 5000,
        host: 'localhost',
      });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      const html = await response.text();

      expect(html).toContain("window.MASTRA_SERVER_PORT = '5000'");
    });

    it('should replace hideCloudCta placeholder based on environment variable', async () => {
      const originalEnv = process.env.MASTRA_HIDE_CLOUD_CTA;
      try {
        process.env.MASTRA_HIDE_CLOUD_CTA = 'true';
        vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 4111, host: 'localhost' });
        const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

        const response = await app.request('/admin');
        const html = await response.text();

        expect(html).toContain("window.MASTRA_HIDE_CLOUD_CTA = 'true'");
      } finally {
        if (originalEnv !== undefined) {
          process.env.MASTRA_HIDE_CLOUD_CTA = originalEnv;
        } else {
          delete process.env.MASTRA_HIDE_CLOUD_CTA;
        }
      }
    });

    it('should replace templates placeholder based on environment variable', async () => {
      const originalEnv = process.env.MASTRA_TEMPLATES;
      try {
        process.env.MASTRA_TEMPLATES = 'true';
        vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 4111, host: 'localhost' });
        const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

        const response = await app.request('/admin');
        const html = await response.text();

        expect(html).toContain("window.MASTRA_TEMPLATES = 'true'");
      } finally {
        if (originalEnv !== undefined) {
          process.env.MASTRA_TEMPLATES = originalEnv;
        } else {
          delete process.env.MASTRA_TEMPLATES;
        }
      }
    });

    it('should enable agent signals by default and preserve explicit opt-out', async () => {
      const originalEnv = process.env.MASTRA_AGENT_SIGNALS;
      try {
        delete process.env.MASTRA_AGENT_SIGNALS;
        vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 4111, host: 'localhost' });
        const defaultApp = await createHonoServer(mockMastra, { tools: {}, studio: true });

        const defaultResponse = await defaultApp.request('/admin');
        const defaultHtml = await defaultResponse.text();

        expect(defaultHtml).toContain("window.MASTRA_AGENT_SIGNALS = 'true'");

        process.env.MASTRA_AGENT_SIGNALS = 'false';
        const optOutApp = await createHonoServer(mockMastra, { tools: {}, studio: true });

        const optOutResponse = await optOutApp.request('/admin');
        const optOutHtml = await optOutResponse.text();

        expect(optOutHtml).toContain("window.MASTRA_AGENT_SIGNALS = 'false'");
      } finally {
        if (originalEnv !== undefined) {
          process.env.MASTRA_AGENT_SIGNALS = originalEnv;
        } else {
          delete process.env.MASTRA_AGENT_SIGNALS;
        }
      }
    });
  });

  describe('Static asset serving with studioBase path', () => {
    it('should serve assets from prefixed path when studioBase path is set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/custom-path', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      // Assets should be accessible at /studioBase-path/assets/*
      const response = await app.request('/custom-path/assets/style.css');
      // Returns 404 because serveStatic is mocked, but route should be registered
      expect([200, 404]).toContain(response.status);
    });

    it('should serve assets from root when studioBase path is root', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/assets/style.css');
      expect([200, 404]).toContain(response.status);
    });

    it('should strip studioBase path when rewriting request paths for static assets', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      // The implementation strips the studioBase path prefix when serving static files
      // so /admin/assets/x.js maps to ./studio/assets/x.js
      const response = await app.request('/admin/assets/index.js');
      expect([200, 404]).toContain(response.status);
    });
  });

  describe('Route matching logic', () => {
    it('should serve studio HTML for studioBase path and sub-routes', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const route of ['/studio', '/studio/agents', '/studio/page.html']) {
        const response = await app.request(route);
        expect(response.status).toBe(200);
        expect(response.headers.get('Content-Type')).toBe('text/html');
      }
    });

    it('should serve welcome HTML for routes not matching studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const route of ['/other', '/stud']) {
        const response = await app.request(route);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('Welcome to Mastra');
      }
    });

    it('should skip API routes regardless of studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/api/agents');
      // API route returns JSON, not studio HTML
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toContain('application/json');
    });

    it('should handle static file requests with studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/custom-path' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const path of ['/custom-path/mastra.svg', '/custom-path/assets/index.js', '/custom-path/test.js']) {
        const response = await app.request(path);
        expect([200, 404]).toContain(response.status);
      }
    });

    it('should not serve static files without studioBase path prefix when studioBase path is set', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/custom-path' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/mastra.svg');
      if (response.status === 200) {
        const content = await response.text();
        expect(content).toContain('Welcome to Mastra');
      } else {
        expect(response.status).toBe(404);
      }
    });
  });

  describe('unmatched /web JSON requests (#30943)', () => {
    // Factory mounts optional JSON APIs under /web and only when credentials exist. An unmatched
    // /web GET that explicitly accepts JSON must not fall through to the Studio/welcome HTML catch-all
    // (a false 200), so the client sees a 404 and hides the unavailable feature instead of retrying.
    it('returns 404 instead of HTML for unmatched /web JSON GETs under the root studio base', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({});
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const path of ['/web', '/web/integrations/platform/jira/connections']) {
        const response = await app.request(path, { headers: { Accept: 'application/json' } });
        expect(response.status).toBe(404);
        expect(response.headers.get('Content-Type') ?? '').not.toContain('text/html');
        const body = await response.text();
        expect(body).not.toContain('Welcome to Mastra');
        expect(body).not.toContain('<!DOCTYPE html>');
      }
    });

    it('returns 404 instead of HTML for unmatched /web JSON GETs under a non-root studio base', async () => {
      // With studioBase '/studio', unmatched /web would otherwise serve the welcome HTML branch.
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const path of ['/web', '/web/integrations/platform/jira/connections']) {
        const response = await app.request(path, { headers: { Accept: 'application/json' } });
        expect(response.status).toBe(404);
        expect(response.headers.get('Content-Type') ?? '').not.toContain('text/html');
      }
    });

    it.each([
      { accept: 'application/json', desc: 'plain JSON' },
      { accept: 'Application/JSON', desc: 'JSON with different casing' },
      { accept: 'application/json; charset=utf-8', desc: 'JSON with a parameter' },
      { accept: 'application/json;q=0.9', desc: 'JSON with a positive quality' },
      { accept: 'text/html, application/json;q=0.5', desc: 'HTML alongside acceptable JSON' },
      {
        accept: 'application/json;profile="x;q=0;y"',
        desc: 'JSON whose quoted parameter contains q=0',
      },
      {
        accept: 'text/html;profile="x, application/json, y", application/json',
        desc: 'a real JSON range after a quoted one',
      },
    ])('returns 404 for an unmatched /web request with $desc', async ({ accept }) => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/web', { headers: { Accept: accept } });
      expect(response.status).toBe(404);
      expect(response.headers.get('Content-Type') ?? '').not.toContain('text/html');
      expect(await response.text()).not.toContain('Welcome to Mastra');
    });

    it.each([
      { accept: 'text/html', desc: 'HTML only' },
      { accept: '*/*', desc: 'a wildcard' },
      { accept: 'text/html, application/json;q=0', desc: 'HTML alongside JSON rejected with q=0' },
      { accept: 'application/json-seq', desc: 'the distinct application/json-seq media type' },
      {
        accept: 'text/html;profile="x, application/json, y"',
        desc: 'HTML whose quoted parameter contains a JSON range',
      },
      {
        accept: 'text/html;profile="x, application/json',
        desc: 'HTML with an unterminated quoted parameter',
      },
    ])('keeps the HTML fallback for an unmatched /web request with $desc', async ({ accept }) => {
      // Only an explicit application/json media range may skip the HTML fallback: wildcards, a
      // rejected (q=0) JSON range, lookalike media types and quoted parameter values that merely
      // contain `application/json` must still reach the Studio/welcome HTML.
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/web', { headers: { Accept: accept } });
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
      expect(await response.text()).toContain('Welcome to Mastra');
    });

    it('still serves HTML for an unmatched /web browser request without a JSON Accept', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/web', { headers: { Accept: 'text/html' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
      expect(await response.text()).toContain('Welcome to Mastra');
    });

    it('classifies a long, delimiter-heavy Accept header without stalling', async () => {
      // The Accept header is client-controlled, so the quoted-string scan has to stay linear. This
      // header is a few dozen kilobytes of ranges whose quoted parameters are packed with the very
      // delimiters the parser splits on; a quadratic split would not finish inside the timeout.
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const quotedNoise = `text/html;profile="${'x, y; q=0, '.repeat(200)}"`;
      const accept = `${Array.from({ length: 20 }, () => quotedNoise).join(', ')}, application/json`;

      const response = await app.request('/web', { headers: { Accept: accept } });
      expect(response.status).toBe(404);
      expect(response.headers.get('Content-Type') ?? '').not.toContain('text/html');
    }, 15_000);

    it('does not treat /webhooks as a /web JSON API path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/webhooks', { headers: { Accept: 'application/json' } });
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
    });
  });

  describe('Deep nested studioBase paths', () => {
    it('should handle deep nested studioBase paths with studioBase tag replacement', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio/v1/app' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const statusResponse = await app.request('/studio/v1/app/__hot-reload-status');
      expect(statusResponse.status).toBe(200);

      const htmlResponse = await app.request('/studio/v1/app');
      const html = await htmlResponse.text();
      // Base tag should contain the full nested path
      expect(html).toContain('<base href="/studio/v1/app/" />');
      expect(html).toContain("window.MASTRA_STUDIO_BASE_PATH = '/studio/v1/app'");
      // Relative paths remain unchanged - browser resolves them via base tag
      expect(html).toContain('href="./mastra.svg"');
    });
  });

  describe('Health check route', () => {
    it('should serve health check at root regardless of studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/health');
      expect(response.status).toBe(200);
      const data = await response.json();
      expect(data).toHaveProperty('status');
    });

    it('should serve studio HTML at /studioBase/health, not health check', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/studio/health');
      const html = await response.text();
      expect(html).toContain('<!DOCTYPE html>');
    });
  });

  describe('Edge cases', () => {
    it.each([
      { studioBase: '/my-app_v2', desc: 'special characters' },
      { studioBase: '/a', desc: 'single character' },
      { studioBase: '/v1', desc: 'numeric' },
    ])('should handle $desc studioBase path', async ({ studioBase }) => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request(`${studioBase}/__hot-reload-status`);
      expect(response.status).toBe(200);
    });

    it('should serve welcome HTML when studio is disabled', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/studio' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: false });

      const response = await app.request('/');
      const html = await response.text();
      expect(html).toContain('Welcome to Mastra');
    });

    it('should handle case-sensitive studioBase paths', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/Admin' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/Admin/__hot-reload-status');
      expect(response.status).toBe(200);

      const responseLower = await app.request('/admin/__hot-reload-status');
      expect([200, 404]).toContain(responseLower.status);
      if (responseLower.status === 200) {
        const html = await responseLower.text();
        expect(html).toContain('Welcome to Mastra');
      }
    });

    it('should serve studio HTML for all routes under studioBase path', async () => {
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/test' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      for (const route of ['/test', '/test/', '/test/agents', '/test/workflows']) {
        const response = await app.request(route);
        expect(response.status).toBe(200);
        const html = await response.text();
        expect(html).toContain('<!DOCTYPE html>');
      }
    });
  });

  describe('isDev option integration', () => {
    it.each([
      { isDev: true, expectedStatus: 200 },
      { isDev: false, expectedStatus: 404 },
    ])(
      'should $isDev ? "register" : "not register" restart handler when isDev=$isDev',
      async ({ isDev, expectedStatus }) => {
        vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin' });
        const app = await createHonoServer(mockMastra, { tools: {}, studio: true, isDev });

        const response = await app.request('/__restart-active-workflow-runs', { method: 'POST' });
        expect(response.status).toBe(expectedStatus);
      },
    );
  });

  describe('MASTRA_STUDIO_PATH environment variable', () => {
    const originalEnv = process.env.MASTRA_STUDIO_PATH;

    afterEach(() => {
      if (originalEnv !== undefined) {
        process.env.MASTRA_STUDIO_PATH = originalEnv;
      } else {
        delete process.env.MASTRA_STUDIO_PATH;
      }
    });

    it('should use MASTRA_STUDIO_PATH when set', async () => {
      process.env.MASTRA_STUDIO_PATH = '/custom/path/to/studio';
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
      // readFile should be called with the custom path
      expect(readFile).toHaveBeenCalledWith('/custom/path/to/studio/index.html', 'utf-8');
    });

    it('should default to ./studio relative to cwd when MASTRA_STUDIO_PATH is not set', async () => {
      delete process.env.MASTRA_STUDIO_PATH;
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/');
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
      // readFile should be called with path relative to cwd
      expect(readFile).toHaveBeenCalledWith(expect.stringContaining('studio/index.html'), 'utf-8');
    });

    it('should work with custom studioBase and MASTRA_STUDIO_PATH together', async () => {
      process.env.MASTRA_STUDIO_PATH = '/opt/mastra/studio';
      vi.mocked(mockMastra.getServer).mockReturnValue({ studioBase: '/admin', port: 4111, host: 'localhost' });
      const app = await createHonoServer(mockMastra, { tools: {}, studio: true });

      const response = await app.request('/admin');
      expect(response.status).toBe(200);
      expect(response.headers.get('Content-Type')).toBe('text/html');
      const html = await response.text();
      expect(html).toContain('<base href="/admin/" />');
      expect(readFile).toHaveBeenCalledWith('/opt/mastra/studio/index.html', 'utf-8');
    });
  });
});
