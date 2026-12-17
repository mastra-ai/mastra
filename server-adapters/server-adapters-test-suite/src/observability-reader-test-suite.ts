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
 * with `{ from: 'reader', path }`, or with `respond()` when a test sets it.
 */
function recordingReader() {
  const calls: ReaderCall[] = [];
  let respond: (call: ReaderCall) => Response = call => Response.json({ from: 'reader', path: call.path });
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

/** Sends `GET path` as written: `fetch` and `new URL` resolve `.` and `..` segments, `%2E%2E` included. */
function getRawPath(url: string, path: string) {
  return new Promise<number | undefined>((resolve, reject) => {
    const { hostname, port } = new URL(url);
    httpRequest({ hostname, port, path }, res => {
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
    const exporter = new TestExporter();
    const storage = new InMemoryStore();
    const mastra = new Mastra({
      logger: false,
      environment: options.environment,
      storage,
      observability: new Observability({
        configs: { default: { serviceName: 'reader-test', exporters: [exporter] } },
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
    });
    server = await startServer(mastra);
    const store = async () => (await storage.getStore('observability'))!;
    return { ...recording, mastra, exporter, store, url: server.url };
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
        headers: { authorization: 'Bearer viewer', cookie: 'session=viewer', 'x-api-key': 'app-key' },
      });
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ from: 'reader', path: '/traces' });
      expect(new URL(calls[0]!.url).search).toBe('?page=0&perPage=3');
      expect(calls[0]!.body).toBe('');
      // Of the caller's headers, only `accept` reaches the reader: any other may be a credential for this app.
      expect(Object.keys(calls[0]!.headers)).toEqual(['accept']);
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

    // The app writes to its own store; its exporters carry the feedback to where the reader reads.
    it("adding feedback writes to the app's store and exporters, not the reader", async () => {
      const { url, calls, store, exporter, mastra } = await start({ auth: true });
      const feedback = { traceId: 't1', feedbackType: 'thumbs', value: 1, feedbackUserId: 'someone-else' };
      const response = await fetch(`${url}/api/observability/feedback`, {
        method: 'POST',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        body: JSON.stringify({ feedback }),
      });
      expect(response.status).toBe(200);
      const { data } = (await response.json()) as { data: { feedbackId: string } };

      expect(await (await store()).getFeedbackById(data.feedbackId)).toMatchObject({
        traceId: 't1',
        feedbackUserId: 'user_admin',
      });
      await mastra.observability.flush?.();
      expect(exporter.getFeedbackEvents().map(event => event.feedback)).toMatchObject([
        { feedbackId: data.feedbackId, feedbackUserId: 'user_admin' },
      ]);
      expect(calls).toHaveLength(0);
    });

    // Deleting the app's copy would report success while the reader's data stays.
    it('answers 501 to deleting scores and keeps the score', async () => {
      const { url, calls, store } = await start({ auth: true });
      await (
        await store()
      ).createScore({
        score: { scoreId: 'score-1', traceId: 't1', scorerId: 'accuracy', score: 1, timestamp: new Date() } as never,
      });

      const response = await fetch(`${url}/api/observability/scores`, {
        method: 'DELETE',
        headers: { authorization: 'Bearer admin', 'content-type': 'application/json' },
        body: JSON.stringify({ scoreIds: ['score-1'] }),
      });

      expect(response.status).toBe(501);
      expect(await response.json()).toMatchObject({ code: 'OBSERVABILITY_READER_UNSUPPORTED' });
      expect(await (await store()).getScoreById('score-1')).not.toBeNull();
      expect(calls).toHaveLength(0);
    });

    it('sends the reader only the query params the route declares', async () => {
      const { url, calls } = await start({ auth: true });
      const response = await fetch(`${url}/api/observability/traces?apiKey=secret&perPage=5`, {
        headers: { authorization: 'Bearer viewer' },
      });

      expect(response.status).toBe(200);
      const forwarded = new URL(calls[0]!.url).searchParams;
      expect(forwarded.has('apiKey')).toBe(false);
      expect(forwarded.get('perPage')).toBe('5');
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

  it.each([
    ['search=from-query', 'a query param'],
    ['search%5Ba%5D=b', 'a bracket-notation query param'],
  ])("doesn't fill an omitted body field from %s (%s)", async query => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/traces/query/fields?${query}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ timeRange, predicateScope: 'trace' }),
    });
    expect(response.status).toBe(200);
    expect(new URL(calls[0]!.url).search).toBe('');
    expect(JSON.parse(calls[0]!.body)).toEqual({ timeRange, predicateScope: 'trace', limit: 25 });
  });

  // The Platform applies the same pagination defaults.
  it("sends a GET's validated query, defaults included, and no body", async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/traces/t1/s1/scores`);
    expect(response.status).toBe(200);
    expect(calls).toMatchObject([{ method: 'GET', path: '/traces/t1/s1/scores' }]);
    expect(new URL(calls[0]!.url).search).toBe('?page=0&perPage=10');
    expect(calls[0]!.body).toBe('');
  });

  // Some adapters decode `%2E%2E` to a `..` path param; others resolve it before routing.
  it("doesn't let a path param take the reader outside the route's path", async () => {
    const { url, calls } = await start();
    const status = await getRawPath(url, '/api/observability/traces/%2E%2E/%2E%2E/scores');
    expect(calls).toEqual([]);
    expect(status).not.toBe(200);
  });

  it('sends path params in the path', async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/feedback/f%2F1?apiKey=secret`);
    expect(response.status).toBe(200);
    expect(calls).toMatchObject([{ method: 'GET', path: '/feedback/f%2F1' }]);
    expect(new URL(calls[0]!.url).pathname).toBe('/api/observability/feedback/f%2F1');
    expect(new URL(calls[0]!.url).search).toBe('');
    expect(calls[0]!.body).toBe('');
  });

  it("passes the reader's error status and body through, without its cookies", async () => {
    const { url, respondWith } = await start();
    respondWith(() =>
      Response.json(
        { error: 'Not on the Platform' },
        { status: 404, headers: { 'set-cookie': 'platform=1; Path=/', 'x-upstream': 'platform' } },
      ),
    );
    const response = await fetch(`${url}/api/observability/traces/missing`);
    expect(response.status).toBe(404);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect(response.headers.get('x-upstream')).toBeNull();
    expect(await response.json()).toEqual({ error: 'Not on the Platform' });
  });

  it("answers 502 when the reader's credentials are refused", async () => {
    const { url, respondWith } = await start();
    respondWith(() => Response.json({ error: 'Invalid token' }, { status: 401 }));
    const response = await fetch(`${url}/api/observability/scores`);
    expect(response.status).toBe(502);
  });

  it('sends each value of a filter as its own query param', async () => {
    const { url, calls } = await start();
    const response = await fetch(`${url}/api/observability/scores?scorerId=a&scorerId=b`);
    expect(response.status).toBe(200);
    expect(new URL(calls[0]!.url).searchParams.getAll('scorerId')).toEqual(['a', 'b']);
  });
}
