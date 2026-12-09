import type { MastraBrowser } from '@mastra/core/browser';
import type { Mastra } from '@mastra/core/mastra';
import type { MastraAuthConfig } from '@mastra/core/server';
import { Hono } from 'hono';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { setupBrowserStream } from '../index.js';
import type { BrowserStreamOrigin } from '../index.js';
import { TICKET_ISSUANCE_LIMIT } from '../upgrade-tickets.js';

/**
 * Minimal Mastra stand-in. `createAuthMiddleware` only reads `getServer().auth`,
 * so a stub keeps these tests from booting a full Mastra instance.
 */
function createStubMastra(auth?: MastraAuthConfig): Mastra {
  return {
    getServer: () => ({ auth }),
    getStudio: () => undefined,
    getLogger: () => undefined,
  } as unknown as Mastra;
}

interface MockMastraBrowser {
  hasThreadSession: ReturnType<typeof vi.fn>;
  getScope: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  closeThreadSession: ReturnType<typeof vi.fn>;
}

function createMockToolset(overrides: Partial<MockMastraBrowser> = {}): MockMastraBrowser {
  return {
    hasThreadSession: vi.fn().mockReturnValue(false),
    getScope: vi.fn().mockReturnValue('shared'),
    close: vi.fn().mockResolvedValue(undefined),
    closeThreadSession: vi.fn().mockResolvedValue(undefined),
    ...overrides,
  };
}

describe('hono browser-stream routes', () => {
  let app: Hono;
  let toolsets: Map<string, MockMastraBrowser>;
  let getToolset: (agentId: string) => MastraBrowser | undefined;

  beforeEach(async () => {
    app = new Hono();
    toolsets = new Map();
    getToolset = ((agentId: string) => toolsets.get(agentId)) as (agentId: string) => MastraBrowser | undefined;
    await setupBrowserStream(app, { mastra: createStubMastra(), getToolset });
  });

  describe('GET /api/agents/:agentId/browser/session (probe)', () => {
    it('returns hasSession: false and screencastAvailable: true when no toolset is configured', async () => {
      const response = await app.request('http://localhost/api/agents/agent-without-browser/browser/session');

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ hasSession: false, screencastAvailable: true });
    });

    it('returns hasSession: false when toolset exists but no threadId is provided', async () => {
      const toolset = createMockToolset();
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/session');

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ hasSession: false, screencastAvailable: true });
      expect(toolset.hasThreadSession).not.toHaveBeenCalled();
    });

    it('returns hasSession: true when toolset reports an active session for the thread', async () => {
      const toolset = createMockToolset({ hasThreadSession: vi.fn().mockReturnValue(true) });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/session?threadId=thread-1');

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ hasSession: true, screencastAvailable: true });
      expect(toolset.hasThreadSession).toHaveBeenCalledWith('thread-1');
    });

    it('returns hasSession: false when toolset reports no session for the thread', async () => {
      const toolset = createMockToolset({ hasThreadSession: vi.fn().mockReturnValue(false) });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/session?threadId=thread-1');

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ hasSession: false, screencastAvailable: true });
      expect(toolset.hasThreadSession).toHaveBeenCalledWith('thread-1');
    });

    it('returns screencastAvailable: true regardless of session state when the route is registered', async () => {
      // The probe route is only registered when setupBrowserStream succeeds, so the
      // screencastAvailable: false path is exercised in the deployer fallback, not here.
      const toolset = createMockToolset();
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/session?threadId=thread-1');
      const body = (await response.json()) as { screencastAvailable: boolean };

      expect(body.screencastAvailable).toBe(true);
    });
  });

  describe('POST /api/agents/:agentId/browser/close', () => {
    it('returns 404 when no toolset is configured for the agent', async () => {
      const response = await app.request('http://localhost/api/agents/agent-without-browser/browser/close', {
        method: 'POST',
      });

      expect(response.status).toBe(404);
      await expect(response.json()).resolves.toEqual({ error: 'No browser session for this agent' });
    });

    it('closes the entire toolset for shared scope', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('shared') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId: 'thread-1' }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(toolset.close).toHaveBeenCalledTimes(1);
      expect(toolset.closeThreadSession).not.toHaveBeenCalled();
    });

    it('closes only the thread session for thread scope when threadId is provided', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('thread') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId: 'thread-1' }),
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(toolset.closeThreadSession).toHaveBeenCalledWith('thread-1');
      expect(toolset.close).not.toHaveBeenCalled();
    });

    it('closes the entire toolset for thread scope when no threadId is provided', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('thread') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(toolset.close).toHaveBeenCalledTimes(1);
      expect(toolset.closeThreadSession).not.toHaveBeenCalled();
    });

    it('rejects a non-string threadId without closing any session', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('thread') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ threadId: 123 }),
      });

      expect(response.status).toBe(400);
      await expect(response.json()).resolves.toEqual({ error: 'threadId must be a string' });
      expect(toolset.close).not.toHaveBeenCalled();
      expect(toolset.closeThreadSession).not.toHaveBeenCalled();
    });

    it('tolerates a missing or invalid request body', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('shared') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: 'not-json',
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
      expect(toolset.close).toHaveBeenCalledTimes(1);
    });

    it('rejects an oversized close request body before parsing it', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('shared') });
      toolsets.set('agent-1', toolset);

      const body = JSON.stringify({ threadId: 'x'.repeat(8 * 1024) });

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        // A constructed Request carries no content-length, so declare it to take
        // the header branch of the body limit rather than the streaming one.
        headers: { 'content-type': 'application/json', 'content-length': String(body.length) },
        body,
      });

      expect(response.status).toBe(413);
      await expect(response.json()).resolves.toEqual({ error: 'Request body too large' });
      expect(toolset.close).not.toHaveBeenCalled();
    });

    it('rejects an oversized close body sent without a content-length header', async () => {
      const toolset = createMockToolset({ getScope: vi.fn().mockReturnValue('shared') });
      toolsets.set('agent-1', toolset);

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'transfer-encoding': 'chunked' },
        body: JSON.stringify({ threadId: 'x'.repeat(8 * 1024) }),
      });

      expect(response.status).toBe(413);
      expect(toolset.close).not.toHaveBeenCalled();
    });

    it('returns 500 when the toolset throws during close', async () => {
      const toolset = createMockToolset({
        getScope: vi.fn().mockReturnValue('shared'),
        close: vi.fn().mockRejectedValue(new Error('boom')),
      });
      toolsets.set('agent-1', toolset);

      // Silence the expected console.error from the handler so test output stays clean.
      const consoleErrorSpy = vi.spyOn(console, 'error').mockImplementation(() => {});

      const response = await app.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
      });

      expect(response.status).toBe(500);
      await expect(response.json()).resolves.toEqual({ error: 'Failed to close browser' });

      consoleErrorSpy.mockRestore();
    });
  });

  describe('custom apiPrefix', () => {
    it('mounts the probe and close routes under a custom apiPrefix', async () => {
      const customApp = new Hono();
      const customToolsets = new Map<string, MockMastraBrowser>();
      const customGetToolset = ((agentId: string) => customToolsets.get(agentId)) as (
        agentId: string,
      ) => MastraBrowser | undefined;

      await setupBrowserStream(customApp, {
        mastra: createStubMastra(),
        getToolset: customGetToolset,
        apiPrefix: '/custom/v1',
      });

      const toolset = createMockToolset({ hasThreadSession: vi.fn().mockReturnValue(true) });
      customToolsets.set('agent-1', toolset);

      const probe = await customApp.request(
        'http://localhost/custom/v1/agents/agent-1/browser/session?threadId=thread-1',
      );
      expect(probe.status).toBe(200);
      await expect(probe.json()).resolves.toEqual({ hasSession: true, screencastAvailable: true });

      // Default prefix should NOT respond when a custom prefix is set.
      const defaultProbe = await customApp.request('http://localhost/api/agents/agent-1/browser/session');
      expect(defaultProbe.status).toBe(404);

      const close = await customApp.request('http://localhost/custom/v1/agents/agent-1/browser/close', {
        method: 'POST',
      });
      expect(close.status).toBe(200);
    });

    it('normalizes a trailing slash on apiPrefix', async () => {
      const customApp = new Hono();
      const customGetToolset = (() => undefined) as (agentId: string) => MastraBrowser | undefined;

      await setupBrowserStream(customApp, {
        mastra: createStubMastra(),
        getToolset: customGetToolset,
        apiPrefix: '/api/',
      });

      const probe = await customApp.request('http://localhost/api/agents/agent-1/browser/session');
      expect(probe.status).toBe(200);
    });
  });

  describe('authentication', () => {
    const authConfig: MastraAuthConfig = {
      authenticateToken: async (token, request) => {
        // `Request` (fetch) and `HonoRequestLike` are both accepted here; only the
        // latter exposes `header()`, which is what the adapter passes.
        const cookie = (request as { header?: (name: string) => string | undefined }).header?.('cookie');
        const credential = token || cookie?.match(/session=([^;]+)/)?.[1];
        return credential === 'valid-token' ? { id: 'user-1', role: 'user' } : null;
      },
    };

    let authedApp: Hono;
    let authedToolsets: Map<string, MockMastraBrowser>;
    let authedGetToolset: (agentId: string) => MastraBrowser | undefined;

    beforeEach(async () => {
      authedApp = new Hono();
      authedToolsets = new Map();
      authedGetToolset = ((agentId: string) => authedToolsets.get(agentId)) as (
        agentId: string,
      ) => MastraBrowser | undefined;

      await setupBrowserStream(authedApp, {
        mastra: createStubMastra(authConfig),
        getToolset: authedGetToolset,
      });
    });

    it('rejects an unauthenticated session probe', async () => {
      const response = await authedApp.request('http://localhost/api/agents/agent-1/browser/session?threadId=thread-1');

      expect(response.status).toBe(401);
    });

    it('rejects an unauthenticated close request without closing the browser', async () => {
      const toolset = createMockToolset();
      authedToolsets.set('agent-1', toolset);

      const response = await authedApp.request('http://localhost/api/agents/agent-1/browser/close', { method: 'POST' });

      expect(response.status).toBe(401);
      expect(toolset.close).not.toHaveBeenCalled();
      expect(toolset.closeThreadSession).not.toHaveBeenCalled();
    });

    it('rejects an unauthenticated WebSocket upgrade', async () => {
      // The upgrade path is not under apiPrefix, so this proves the route itself is
      // gated rather than relying on the `/api/*` protected pattern.
      const response = await authedApp.request('http://localhost/browser/agent-1/stream?threadId=thread-1');

      expect(response.status).toBe(401);
    });

    it('allows the session probe with a valid Authorization header', async () => {
      const response = await authedApp.request(
        'http://localhost/api/agents/agent-1/browser/session?threadId=thread-1',
        {
          headers: { Authorization: 'Bearer valid-token' },
        },
      );

      expect(response.status).toBe(200);
    });

    it('allows the session probe with a valid apiKey query param', async () => {
      const response = await authedApp.request(
        'http://localhost/api/agents/agent-1/browser/session?apiKey=valid-token',
      );

      expect(response.status).toBe(200);
    });

    it('allows the session probe with a valid session cookie', async () => {
      const response = await authedApp.request(
        'http://localhost/api/agents/agent-1/browser/session?threadId=thread-1',
        {
          headers: { Cookie: 'session=valid-token' },
        },
      );

      expect(response.status).toBe(200);
    });

    it('allows the close request with a valid token', async () => {
      authedToolsets.set('agent-1', createMockToolset());

      const response = await authedApp.request('http://localhost/api/agents/agent-1/browser/close', {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(response.status).toBe(200);
      await expect(response.json()).resolves.toEqual({ success: true });
    });
  });

  describe('WebSocket origin validation', () => {
    const authConfig: MastraAuthConfig = {
      authenticateToken: async (token, request) => {
        const cookie = (request as { header?: (name: string) => string | undefined }).header?.('cookie');
        const credential = token || cookie?.match(/session=([^;]+)/)?.[1];
        return credential === 'valid-token' ? { id: 'user-1', role: 'user' } : null;
      },
    };

    const allowedOrigin = 'https://studio.example.com';
    const streamPath = 'http://localhost/browser/agent-1/stream?threadId=thread-1';

    async function setupWithOrigins(allowedOrigins?: BrowserStreamOrigin) {
      const originApp = new Hono();
      await setupBrowserStream(originApp, {
        mastra: createStubMastra(authConfig),
        getToolset: () => undefined,
        allowedOrigins,
      });
      return originApp;
    }

    it('rejects an upgrade from a disallowed origin', async () => {
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com' },
      });

      expect(response.status).toBe(403);
    });

    it('rejects a disallowed origin even when the request carries a valid session cookie', async () => {
      // This is the cross-site WebSocket hijacking case: the cookie is valid, but the
      // page driving the handshake is not allowed to use it.
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(403);
    });

    it('lets an allow-listed origin through to the WebSocket route', async () => {
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: { Origin: allowedOrigin, Cookie: 'session=valid-token' },
      });

      // A plain request carries no upgrade headers, so `upgradeWebSocket` declines it.
      // The point is that the origin check and auth both passed (not 403/401).
      expect(response.status).toBe(404);
    });

    it('does not block non-browser clients that send no Origin header', async () => {
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath);

      // Falls through the origin check to auth, which rejects the missing credential.
      expect(response.status).toBe(401);
    });

    it('stays permissive when no origin allowlist is configured', async () => {
      const originApp = await setupWithOrigins();

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(404);
    });

    it('treats an explicit wildcard as allow-all', async () => {
      const originApp = await setupWithOrigins('*');

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(404);
    });

    it('supports a predicate for the allowlist', async () => {
      const originApp = await setupWithOrigins(origin => (origin.endsWith('.example.com') ? origin : undefined));

      const allowed = await originApp.request(streamPath, {
        headers: { Origin: 'https://other.example.com', Cookie: 'session=valid-token' },
      });
      const denied = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.test', Cookie: 'session=valid-token' },
      });

      expect(allowed.status).toBe(404);
      expect(denied.status).toBe(403);
    });

    it('does not treat a wildcard entry inside an array as allow-all', async () => {
      // Hono's array form matches literal origins, so `['*']` names an origin called
      // "*". Anything else must be rejected instead of silently allowing every origin.
      const originApp = await setupWithOrigins(['*']);

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(403);
    });

    it('does not treat a callback that echoes a different origin as approval', async () => {
      // Hono echoes the callback's return value; a browser then blocks the request
      // when it differs from the request origin. Approving it here would accept
      // origins that the same config rejects on every HTTP route.
      const originApp = await setupWithOrigins(() => allowedOrigin);

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(403);
    });

    it('allows every origin when the callback returns the wildcard', async () => {
      const originApp = await setupWithOrigins(() => '*');

      const response = await originApp.request(streamPath, {
        headers: { Origin: 'https://evil.example.com', Cookie: 'session=valid-token' },
      });

      expect(response.status).toBe(404);
    });

    it("allows the server's own origin even when the allowlist names other origins", async () => {
      // A CORS allowlist lists the *other* origins a deployment trusts, so the
      // Studio this server serves must not be locked out of its own stream.
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: {
          Origin: 'http://localhost:4111',
          Host: 'localhost:4111',
          Cookie: 'session=valid-token',
        },
      });

      expect(response.status).toBe(404);
    });

    it('reads the proxied host from x-forwarded-host for the same-origin check', async () => {
      // Behind a TLS-terminating proxy the browser sees `https://app.example.com`
      // while the server sees the internal host in `Host`.
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: {
          Origin: 'https://app.example.com',
          Host: 'internal:4111',
          'X-Forwarded-Host': 'app.example.com, internal:4111',
          Cookie: 'session=valid-token',
        },
      });

      expect(response.status).toBe(404);
    });

    it('still enforces the allowlist for an origin on a different host', async () => {
      const originApp = await setupWithOrigins([allowedOrigin]);

      const response = await originApp.request(streamPath, {
        headers: {
          Origin: 'https://evil.example.com',
          Host: 'localhost:4111',
          Cookie: 'session=valid-token',
        },
      });

      expect(response.status).toBe(403);
    });
  });

  describe('upgrade tickets', () => {
    const authConfig: MastraAuthConfig = {
      authenticateToken: async token => (token === 'valid-token' ? { id: 'user-1', role: 'user' } : null),
    };

    const mintPath = 'http://localhost/api/agents/agent-1/browser/stream-ticket';
    const streamPath = 'http://localhost/browser/agent-1/stream?threadId=thread-1';

    let ticketApp: Hono;

    beforeEach(async () => {
      ticketApp = new Hono();
      await setupBrowserStream(ticketApp, {
        mastra: createStubMastra(authConfig),
        getToolset: () => undefined,
      });
    });

    async function mint(init?: RequestInit) {
      const response = await ticketApp.request(mintPath, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token', 'Content-Type': 'application/json' },
        body: JSON.stringify({ threadId: 'thread-1' }),
        ...init,
      });
      return response;
    }

    it('rejects an unauthenticated ticket request', async () => {
      const response = await ticketApp.request(mintPath, { method: 'POST' });

      expect(response.status).toBe(401);
    });

    it('issues a ticket for an authenticated request', async () => {
      const response = await mint();

      expect(response.status).toBe(200);
      const body = (await response.json()) as { ticket: string; expiresIn: number };
      expect(typeof body.ticket).toBe('string');
      expect(body.ticket.length).toBeGreaterThan(20);
      expect(body.expiresIn).toBeGreaterThan(0);
    });

    it('rejects an oversized ticket request body before parsing it', async () => {
      const response = await mint({ body: JSON.stringify({ threadId: 'x'.repeat(8 * 1024) }) });

      expect(response.status).toBe(413);
    });

    it('does not return the caller credential as the ticket', async () => {
      const response = await mint();
      const body = (await response.json()) as { ticket: string };

      expect(body.ticket).not.toContain('valid-token');
    });

    it('authenticates the upgrade with a ticket instead of a reusable credential', async () => {
      const { ticket } = (await (await mint()).json()) as { ticket: string };

      const response = await ticketApp.request(`${streamPath}&ticket=${encodeURIComponent(ticket)}`);

      // A plain request carries no upgrade headers, so `upgradeWebSocket` declines
      // it. The point is that the gate passed (not 401/403).
      expect(response.status).toBe(404);
    });

    it('rejects an upgrade with an unknown ticket', async () => {
      const response = await ticketApp.request(`${streamPath}&ticket=not-a-real-ticket`);

      expect(response.status).toBe(401);
      await expect(response.json()).resolves.toEqual({ error: 'Invalid or expired upgrade ticket' });
    });

    it('rejects an upgrade with no ticket and no other credential', async () => {
      const response = await ticketApp.request(streamPath);

      expect(response.status).toBe(401);
    });

    it('does not fall back to the apiKey when a presented ticket is invalid', async () => {
      // A client that sends both should not be able to turn a bad ticket into an
      // authenticated session by also presenting a token.
      const response = await ticketApp.request(`${streamPath}&ticket=not-a-real-ticket&apiKey=valid-token`);

      expect(response.status).toBe(401);
    });

    it('still accepts the apiKey when no ticket is presented', async () => {
      const response = await ticketApp.request(`${streamPath}&apiKey=valid-token`);

      expect(response.status).toBe(404);
    });

    it('consumes a ticket so it cannot be replayed', async () => {
      const { ticket } = (await (await mint()).json()) as { ticket: string };

      const first = await ticketApp.request(`${streamPath}&ticket=${encodeURIComponent(ticket)}`);
      const replay = await ticketApp.request(`${streamPath}&ticket=${encodeURIComponent(ticket)}`);

      expect(first.status).toBe(404);
      expect(replay.status).toBe(401);
    });

    it('rejects a ticket minted for a different agent', async () => {
      const { ticket } = (await (await mint()).json()) as { ticket: string };

      const response = await ticketApp.request(
        `http://localhost/browser/agent-2/stream?threadId=thread-1&ticket=${encodeURIComponent(ticket)}`,
      );

      expect(response.status).toBe(401);
    });

    it('rejects a ticket minted for a different thread', async () => {
      const { ticket } = (await (await mint()).json()) as { ticket: string };

      const response = await ticketApp.request(
        `http://localhost/browser/agent-1/stream?threadId=thread-2&ticket=${encodeURIComponent(ticket)}`,
      );

      expect(response.status).toBe(401);
    });

    it('rejects a thread-bound ticket presented without a threadId', async () => {
      const { ticket } = (await (await mint()).json()) as { ticket: string };

      const response = await ticketApp.request(
        `http://localhost/browser/agent-1/stream?ticket=${encodeURIComponent(ticket)}`,
      );

      expect(response.status).toBe(401);
    });

    it('accepts a threadId sent as a query param instead of a body', async () => {
      const response = await ticketApp.request(`${mintPath}?threadId=thread-1`, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });

      expect(response.status).toBe(200);
      const { ticket } = (await response.json()) as { ticket: string };

      const upgrade = await ticketApp.request(`${streamPath}&ticket=${encodeURIComponent(ticket)}`);

      expect(upgrade.status).toBe(404);
    });

    it('mints an agent-scoped ticket when no threadId is sent', async () => {
      const response = await ticketApp.request(mintPath, {
        method: 'POST',
        headers: { Authorization: 'Bearer valid-token' },
      });
      const { ticket } = (await response.json()) as { ticket: string };

      const upgrade = await ticketApp.request(
        `http://localhost/browser/agent-1/stream?ticket=${encodeURIComponent(ticket)}`,
      );

      expect(upgrade.status).toBe(404);
    });

    it('rate limits ticket issuance instead of minting on every request', async () => {
      for (let i = 0; i < TICKET_ISSUANCE_LIMIT; i++) {
        expect((await mint()).status).toBe(200);
      }

      const response = await mint();

      expect(response.status).toBe(429);
      await expect(response.json()).resolves.toEqual({
        error: 'Too many browser stream upgrade tickets requested',
      });
    });
  });
});
