import { request as httpRequest } from 'node:http';
import { Mastra } from '@mastra/core';
import { StaticRBACProvider } from '@mastra/core/auth/ee';
import type { RoleDefinition } from '@mastra/core/auth/ee';
import type { ObservabilityReader } from '@mastra/core/observability';
import { InMemoryStore } from '@mastra/core/storage';
import { Observability, TestExporter } from '@mastra/observability';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

export interface ObservabilityReaderTestConfig {
  /** Serve `mastra` over real HTTP on a loopback port and return its origin, e.g. `http://localhost:1234`. */
  startServer: (mastra: Mastra) => Promise<{ url: string; close: () => Promise<void> }>;
}

interface ReaderCall {
  method: string;
  url: string;
  path: string;
  environment?: string;
  headers: Record<string, string>;
  body: string;
}

/**
 * A reader that answers from "the Platform": it records what the server handed it and answers
 * with `{ from: 'reader', path }`, or with `respond()` when a test sets it. `undefined` from
 * `respond()` leaves the request to the app's own storage.
 */
function recordingReader() {
  const calls: ReaderCall[] = [];
  let respond: (call: ReaderCall) => Response | undefined = call => Response.json({ from: 'reader', path: call.path });
  const reader: ObservabilityReader = {
    async handle(request, { path, environment }) {
      const call = {
        method: request.method,
        url: request.url,
        path,
        environment,
        headers: Object.fromEntries(request.headers),
        body: await request.text(),
      };
      calls.push(call);
      return respond(call);
    },
  };
  return {
    reader,
    calls,
    respondWith(fn: typeof respond) {
      respond = fn;
    },
  };
}

const ROLES: RoleDefinition[] = [
  { id: 'admin', name: 'Admin', permissions: ['*'] },
  { id: 'viewer', name: 'Viewer', permissions: ['observability:read'] },
];

const timeRange = { from: '2026-12-01T00:00:00.000Z', to: '2026-12-02T00:00:00.000Z' };

function setMastraDev(value: string | undefined) {
  if (value === undefined) delete process.env.MASTRA_DEV;
  else process.env.MASTRA_DEV = value;
}

/** Sends `GET path` with a `Host` header of the caller's choosing, which `fetch` doesn't allow. */
function getWithHost(url: string, path: string, host: (port: string) => string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const target = new URL(path, url);
    httpRequest(target, { headers: { host: host(target.port) } }, res => {
      res.resume();
      resolve(res.statusCode);
    })
      .on('error', reject)
      .end();
  });
}

/**
 * `new Observability({ reader })` answers the app's observability routes, after the server's own
 * auth and permission checks. Run on every server adapter. Tests without server auth run as
 * `mastra dev` (`MASTRA_DEV=true`) unless they say otherwise.
 */
export function createObservabilityReaderTestSuite({ startServer }: ObservabilityReaderTestConfig) {
  let server: Awaited<ReturnType<typeof startServer>> | undefined;
  const initialMastraDev = process.env.MASTRA_DEV;

  beforeEach(() => setMastraDev('true'));

  afterEach(async () => {
    await server?.close();
    server = undefined;
    setMastraDev(initialMastraDev);
  });

  async function start(options: { auth?: boolean; environment?: string } = {}) {
    const recording = recordingReader();
    server = await startServer(
      new Mastra({
        logger: false,
        environment: options.environment,
        storage: new InMemoryStore(),
        observability: new Observability({
          configs: { default: { serviceName: 'reader-test', exporters: [new TestExporter()] } },
          reader: recording.reader,
        }),
        server: options.auth
          ? {
              auth: {
                authenticateToken: async (token: string) =>
                  ROLES.some(role => role.id === token) ? { id: `user_${token}`, role: token } : null,
                authorize: async () => true,
              },
              rbac: new StaticRBACProvider<{ role: string }>({
                roles: ROLES,
                getUserRoles: user => [user.role],
              }),
            }
          : undefined,
      }),
    );
    return { ...recording, url: server.url };
  }

  describe('with server auth', () => {
    beforeEach(() => setMastraDev(undefined));

    it('refuses signed-out callers before the reader sees the request', async () => {
      const { url, calls } = await start({ auth: true });
      const response = await fetch(`${url}/api/observability/traces`);
      expect(response.status).toBe(401);
      expect(calls).toHaveLength(0);
    });

    it('lets a user who may read observability read it from the reader', async () => {
      const { url, calls } = await start({ auth: true });
      const response = await fetch(`${url}/api/observability/traces?page=0&perPage=3`, {
        headers: { authorization: 'Bearer viewer', cookie: 'session=viewer' },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ from: 'reader', path: '/traces' });
      expect(new URL(calls[0]!.url).search).toBe('?page=0&perPage=3');
      expect(calls[0]!.body).toBe('');
      // The caller's credentials are for this app, not for wherever the reader reads from.
      expect(calls[0]!.headers).not.toHaveProperty('authorization');
      expect(calls[0]!.headers).not.toHaveProperty('cookie');
    });

    it('refuses a write from a user who may only read, without calling the reader', async () => {
      const { url, calls } = await start({ auth: true });
      const response = await fetch(`${url}/api/observability/scores`, {
        method: 'POST',
        headers: { authorization: 'Bearer viewer', 'content-type': 'application/json' },
        body: JSON.stringify({ score: { scorerId: 'accuracy', score: 1, traceId: 't1' } }),
      });
      expect(response.status).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it('passes a permitted write to the reader', async () => {
      const { url, calls } = await start({ auth: true });
      const response = await fetch(`${url}/api/observability/scores`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        body: JSON.stringify({ score: { scorerId: 'accuracy', score: 1, traceId: 't1' } }),
      });
      expect(response.status).toBe(200);
      expect(calls).toMatchObject([{ method: 'POST', path: '/scores' }]);
      expect(JSON.parse(calls[0]!.body)).toEqual({ score: { scorerId: 'accuracy', score: 1, traceId: 't1' } });
    });

    it('records feedback as the signed-in user, like the route does', async () => {
      const { url, calls } = await start({ auth: true });
      const feedback = { traceId: 't1', feedbackType: 'thumbs', value: 1, feedbackUserId: 'someone-else' };
      const response = await fetch(`${url}/api/observability/feedback`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        body: JSON.stringify({ feedback }),
      });
      expect(response.status).toBe(200);
      expect(JSON.parse(calls[0]!.body)).toMatchObject({ feedback: { ...feedback, feedbackUserId: 'user_admin' } });
    });
  });

  describe('without server auth, under mastra dev', () => {
    it("refuses another web page's requests without calling the reader", async () => {
      const { url, calls } = await start();
      const response = await fetch(`${url}/api/observability/traces`, { headers: { origin: 'https://evil.example' } });
      expect(response.status).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it('refuses requests addressed to a non-loopback host without calling the reader', async () => {
      const { url, calls } = await start();
      const status = await getWithHost(url, '/api/observability/traces', port => `evil.example:${port}`);
      expect(status).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it("answers this machine's Studio from the reader", async () => {
      const { url, calls } = await start({ environment: 'staging' });
      const response = await fetch(`${url}/api/observability/traces/${encodeURIComponent('a/b')}`, {
        headers: { origin: url },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ from: 'reader', path: '/traces/a%2Fb' });
      expect(calls).toMatchObject([{ method: 'GET', environment: 'staging' }]);
    });
  });

  // `Host` is up to the client, so outside `mastra dev` a loopback host proves nothing.
  describe('without server auth, outside mastra dev', () => {
    beforeEach(() => setMastraDev(undefined));

    it('refuses a request claiming a loopback host without calling the reader', async () => {
      const { url, calls } = await start();
      const status = await getWithHost(url, '/api/observability/traces', port => `localhost:${port}`);
      expect(status).toBe(403);
      expect(calls).toHaveLength(0);
    });

    it("refuses this machine's Studio without calling the reader", async () => {
      const { url, calls } = await start();
      const response = await fetch(`${url}/api/observability/traces`, { headers: { origin: url } });
      expect(response.status).toBe(403);
      expect(calls).toHaveLength(0);
    });
  });

  it("sends the validated body, without the server's own params", async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/spans/query`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeRange }),
    });
    expect(response.status).toBe(200);
    expect(calls).toMatchObject([{ method: 'POST', path: '/spans/query' }]);
    expect(JSON.parse(calls[0]!.body)).toEqual({
      timeRange,
      orderBy: [{ field: 'startedAt', direction: 'desc' }],
      page: { limit: 100 },
    });
  });

  it('sends no body on a GET whose query validation fills defaults', async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/traces/t1/s1/scores`);
    expect(response.status).toBe(200);
    expect(calls).toMatchObject([{ method: 'GET', path: '/traces/t1/s1/scores' }]);
    expect(new URL(calls[0]!.url).search).toBe('');
    expect(calls[0]!.body).toBe('');
  });

  it('sends path params in the path, not the body', async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/feedback/f%2F1/review-status`, {
      method: 'PATCH',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ reviewStatus: 'reviewed' }),
    });
    expect(response.status).toBe(200);
    expect(calls).toMatchObject([{ method: 'PATCH', path: '/feedback/f%2F1/review-status' }]);
    expect(JSON.parse(calls[0]!.body)).toEqual({ reviewStatus: 'reviewed' });
  });

  it("answers from the app's own storage when the reader passes", async () => {
    const { url, calls, respondWith } = await start();
    respondWith(() => undefined);
    const response = await fetch(`${url}/api/observability/scores`);
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ scores: [] });
    expect(calls).toHaveLength(1);
  });

  it("passes the reader's error responses through unchanged", async () => {
    const { url, respondWith } = await start();
    respondWith(() =>
      Response.json({ error: 'Not on the Platform' }, { status: 404, headers: { 'x-upstream': 'platform' } }),
    );
    const response = await fetch(`${url}/api/observability/traces/missing`);
    expect(response.status).toBe(404);
    expect(response.headers.get('x-upstream')).toBe('platform');
    expect(await response.json()).toEqual({ error: 'Not on the Platform' });
  });
}
