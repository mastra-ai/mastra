import { execFile } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MastraFilesystem, Workspace } from '@mastra/core/workspace';
import type { PlatformSandboxOptions } from '@mastra/platform-workspace';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { MastraConnectError, MastraPlatform } from './index';

const TOKEN = 'project-token';
const PROJECT_ID = 'proj_1';

type Connection = {
  id: string;
  integrationId: string;
  status: string;
  resourceId: string | null;
  connectUrl: string;
  createdAt: string;
};

/**
 * A stand-in for the Platform services a project token reaches directly: Mastra Connect (`/v2`),
 * Memory (`/v1/memory`), Knowledge (`/v1/knowledge`) and the workspace proxy (`/v1/e2b`). Each
 * rejects a request without the project token, and Connect enforces end-user ownership the way the
 * real service does: an end user's connection is only visible, launchable and removable under a
 * matching `x-mastra-resource-id`.
 */
function platformServices() {
  const connections = new Map<string, Connection>([
    [
      'conn_shared',
      {
        id: 'conn_shared',
        integrationId: 'linear',
        status: 'active',
        resourceId: null,
        connectUrl: '',
        createdAt: '2026-11-01T00:00:00.000Z',
      },
    ],
  ]);
  const threads = new Map<string, { id: string; resourceId: string; title: string }>();
  const messages = new Map<string, unknown[]>();
  const sandboxes = new Map<string, { environmentId: string }>();
  const sshLeases: { sandboxId: string; publicKey: string }[] = [];
  let sshLeaseFailure: { status: number; error: { type: string; message: string } } | undefined;
  const filesystems = new Map([
    ['fs_ready', { status: 'ready', bucketName: 'production-docs', error: null }],
    ['fs_new', { status: 'provisioning', bucketName: null, error: null }],
  ]);
  /** Objects by `bucket/key`, the way the workspace proxy stores them. */
  const objects = new Map<string, string>();
  let nextId = 1;

  async function handle(req: IncomingMessage, res: ServerResponse) {
    const url = new URL(req.url ?? '/', 'http://localhost');
    const method = req.method ?? 'GET';
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = raw && req.headers['content-type']?.includes('json') ? JSON.parse(raw) : undefined;
    const send = (status: number, data?: unknown) => {
      res.writeHead(status, { 'content-type': 'application/json' });
      res.end(data === undefined ? undefined : JSON.stringify(data));
    };
    if (req.headers.authorization !== `Bearer ${TOKEN}`) return send(401, { error: 'unauthorized' });

    const resourceId = req.headers['x-mastra-resource-id'] as string | undefined;
    const path = url.pathname;
    let m: RegExpMatchArray | null;

    // —— Mastra Connect ——
    if (path === '/v2/integrations' && method === 'GET') {
      return send(200, { integrations: [{ id: 'github', displayName: 'GitHub', capabilities: { mcp: true } }] });
    }
    if ((m = path.match(/^\/v2\/projects\/([^/]+)\/connections$/)) && method === 'GET') {
      if (m[1] !== PROJECT_ID) return send(404, { error: 'project not found' });
      const scoped = url.searchParams.get('resourceId');
      const rows = [...connections.values()].filter(
        c =>
          c.status === 'active' &&
          (scoped
            ? c.resourceId === scoped || (url.searchParams.get('includeGlobal') && !c.resourceId)
            : !c.resourceId),
      );
      return send(200, { connections: rows.map(({ connectUrl: _connectUrl, ...row }) => row) });
    }
    if ((m = path.match(/^\/v2\/projects\/([^/]+)\/integrations\/([^/]+)\/connect-sessions$/)) && method === 'POST') {
      if (m[1] !== PROJECT_ID) return send(404, { error: 'project not found' });
      if (!body?.resourceId || body.resourceId !== resourceId) return send(403, { error: 'resource mismatch' });
      const id = `conn_${nextId++}`;
      connections.set(id, {
        id,
        integrationId: m[2]!,
        status: 'pending',
        resourceId: body.resourceId,
        connectUrl: `https://connect.example/${id}`,
        createdAt: new Date().toISOString(),
      });
      // An end user's link is never part of the creation response.
      return send(201, {
        connectionId: id,
        integrationId: m[2],
        connectUrl: null,
        sessionToken: null,
        expiresAt: '2030-01-01T00:00:00.000Z',
      });
    }
    if ((m = path.match(/^\/v2\/connections\/([^/]+)\/connect-url$/)) && method === 'GET') {
      const row = connections.get(m[1]!);
      if (!row || row.status !== 'pending' || row.resourceId !== resourceId) return send(404, { error: 'not found' });
      return send(200, { connectUrl: row.connectUrl, expiresAt: '2030-01-01T00:00:00.000Z' });
    }
    if ((m = path.match(/^\/v2\/connections\/([^/]+)$/)) && method === 'DELETE') {
      const row = connections.get(m[1]!);
      if (!row) return send(404, { error: 'not found' });
      // A project token only removes the end-user connections it proves it owns.
      if (!row.resourceId) return send(403, { error: 'user session required' });
      if (row.resourceId !== resourceId) return send(404, { error: 'not found' });
      connections.delete(row.id);
      return send(204);
    }

    // —— Memory ——
    if ((m = path.match(/^\/v1\/memory\/([^/]+)(\/.*)$/))) {
      if (m[1] !== 'mem_1' || req.headers['x-mastra-project-id'] !== PROJECT_ID)
        return send(404, { error: 'not found' });
      const now = new Date().toISOString();
      const sub = m[2]!;
      let t: RegExpMatchArray | null;
      if (sub === '/threads' && method === 'POST') {
        const thread = { id: body.id ?? `thread_${nextId++}`, resourceId: body.resourceId, title: body.title ?? '' };
        threads.set(thread.id, thread);
        return send(201, { ...thread, metadata: {}, createdAt: now, updatedAt: now });
      }
      if (sub === '/threads' && method === 'GET') {
        const rows = [...threads.values()].filter(x => x.resourceId === url.searchParams.get('resourceId'));
        return send(200, {
          threads: rows.map(x => ({ ...x, metadata: {}, createdAt: now, updatedAt: now })),
          hasMore: false,
        });
      }
      if ((t = sub.match(/^\/threads\/([^/]+)\/messages$/))) {
        const id = decodeURIComponent(t[1]!);
        if (method === 'POST') {
          messages.set(id, [...(messages.get(id) ?? []), ...body.messages]);
          return send(200, { messages: body.messages });
        }
        return send(200, { messages: messages.get(id) ?? [], hasMore: false });
      }
    }

    // —— Knowledge ——
    if ((m = path.match(/^\/v1\/knowledge\/([^/]+)$/)) && method === 'GET') {
      if (m[1] !== 'kn_1') return send(404, { error: 'not found' });
      return send(200, { id: 'kn_1', projectId: PROJECT_ID });
    }
    if ((m = path.match(/^\/v1\/knowledge\/([^/]+)\/operations\/([^/]+)$/)) && method === 'POST') {
      if (m[1] !== 'kn_1') return send(404, { error: 'not found' });
      if (m[2] === 'listPages') return send(200, { result: { pages: [{ id: 'page_1', title: 'Refunds' }] } });
    }

    // —— Platform API: an environment's sandboxes, five to a page, newest first ——
    if ((m = path.match(/^\/v1\/server\/projects\/([^/]+)\/environments\/([^/]+)\/sandboxes$/)) && method === 'GET') {
      if (m[1] !== PROJECT_ID) return send(404, { error: 'Project not found' });
      const page = Number(url.searchParams.get('page') ?? '1');
      const own = [...sandboxes.entries()].filter(([, s]) => s.environmentId === m![2]).reverse();
      return send(200, {
        sandboxes: own
          .slice((page - 1) * 5, page * 5)
          .map(([id, s]) => ({ id, environmentId: s.environmentId, provider: 'e2b', status: 'ready' })),
        hasMore: own.length > page * 5,
        total: own.length,
      });
    }

    // —— Platform API: the record of a sandbox, which names the provider running it ——
    if ((m = path.match(/^\/v1\/server\/projects\/([^/]+)\/sandboxes\/([^/]+)$/)) && method === 'GET') {
      if (m[1] !== PROJECT_ID || !sandboxes.has(m[2]!)) return send(404, { error: 'Sandbox not found' });
      return send(200, {
        id: m[2],
        environmentId: sandboxes.get(m[2]!)!.environmentId,
        provider: 'e2b',
        status: 'ready',
      });
    }

    // —— Platform API: the record of a file system, which names its bucket ——
    if ((m = path.match(/^\/v1\/server\/projects\/([^/]+)\/buckets\/([^/]+)$/)) && method === 'GET') {
      const record = filesystems.get(m[2]!);
      if (m[1] !== PROJECT_ID || !record) return send(404, { detail: 'File system not found' });
      return send(200, { id: m[2], environmentId: 'env_prod', ...record });
    }

    // —— Workspace proxy: a bucket's objects, addressed by bucket name ——
    if ((m = path.match(/^\/v1\/e2b\/projects\/([^/]+)\/fs\/([^/]+)\/(.*)$/))) {
      if (m[1] !== PROJECT_ID) return send(404, { error: 'project not found' });
      const bucket = decodeURIComponent(m[2]!);
      if (![...filesystems.values()].some(f => f.bucketName === bucket)) return send(404, { error: 'no bucket' });
      const key = m[3]!.split('/').map(decodeURIComponent).join('/');
      const id = `${bucket}/${key}`;
      if (method === 'PUT') {
        objects.set(id, raw);
        return send(200, {});
      }
      if (method === 'GET' && key === '') {
        const prefix = url.searchParams.get('prefix') ?? '';
        const delimiter = url.searchParams.get('delimiter');
        const keys = [...objects.keys()]
          .filter(k => k.startsWith(`${bucket}/${prefix}`))
          .map(k => k.slice(bucket.length + 1));
        const rest = (k: string) => k.slice(prefix.length);
        return send(200, {
          contents: keys.filter(k => !delimiter || !rest(k).includes('/')).map(k => ({ key: k, size: 1 })),
          commonPrefixes: delimiter
            ? [...new Set(keys.filter(k => rest(k).includes('/')).map(k => `${prefix}${rest(k).split('/')[0]}/`))]
            : [],
        });
      }
      if (!objects.has(id)) return send(404, { error: 'NoSuchKey' });
      if (method === 'HEAD') {
        res.writeHead(200, { 'content-length': String(Buffer.byteLength(objects.get(id)!)) });
        return res.end();
      }
      if (method === 'GET') {
        res.writeHead(200);
        return res.end(objects.get(id));
      }
    }

    // —— Workspace proxy: run a command and answer with its output ——
    if ((m = path.match(/^\/v1\/e2b\/projects\/([^/]+)\/sandbox\/([^/]+)\/exec$/)) && method === 'POST') {
      if (m[1] !== PROJECT_ID || !sandboxes.has(m[2]!)) {
        return send(404, { error: { type: 'not_found', message: 'sandbox not found' } });
      }
      // Like the providers, a command that outlives its timeout reports `timedOut` with no exit code.
      return execFile(
        'sh',
        ['-c', body.command],
        { env: { PATH: process.env.PATH, ...body.env }, timeout: (body.timeoutSec ?? 0) * 1000 },
        (error, stdout, stderr) => {
          const timedOut = Boolean(error?.killed);
          const exitCode = timedOut ? null : typeof error?.code === 'number' ? error.code : 0;
          send(200, {
            exitCode,
            stdout: timedOut ? '' : stdout,
            stderr: timedOut ? '' : stderr,
            truncated: false,
            timedOut,
          });
        },
      );
    }

    // —— Workspace proxy: authorize a public key and answer with an SSH lease ——
    if ((m = path.match(/^\/v1\/e2b\/projects\/([^/]+)\/sandbox\/([^/]+)\/ssh-lease$/)) && method === 'POST') {
      if (m[1] !== PROJECT_ID || !sandboxes.has(m[2]!)) {
        return send(404, { error: { type: 'not_found', message: 'sandbox not found' } });
      }
      // Mirrors the proxy's `sshLeaseBodySchema`: one OpenSSH public key line.
      if (
        typeof body.publicKey !== 'string' ||
        !/^ssh-ed25519 [A-Za-z0-9+/]+={0,3}( [^\r\n]*)?$/.test(body.publicKey)
      ) {
        return send(400, {
          error: { type: 'invalid_request', message: 'publicKey must be one OpenSSH public key line' },
        });
      }
      if (sshLeaseFailure) {
        const failure = sshLeaseFailure;
        sshLeaseFailure = undefined;
        return send(failure.status, { error: failure.error });
      }
      sshLeases.push({ sandboxId: m[2]!, publicKey: body.publicKey });
      return send(200, {
        provider: 'e2b',
        sandboxId: m[2],
        providerResourceId: `e2b_${m[2]}`,
        url: `wss://proxy.example/tunnel/${m[2]}`,
        headers: { 'x-sandbox-port-key': `port-key-${sshLeases.length}` },
        user: 'user',
        expiresAt: '2030-01-01T00:00:00.000Z',
      });
    }

    // —— Workspace proxy ——
    if ((m = path.match(/^\/v1\/e2b\/projects\/([^/]+)\/sandbox(?:\/([^/]+))?(\/exec-lease)?$/))) {
      if (m[1] !== PROJECT_ID) return send(404, { error: { type: 'not_found', message: 'project not found' } });
      const [, , sandboxId, lease] = m;
      if (!sandboxId && method === 'POST') {
        const id = `sbx_${nextId++}`;
        sandboxes.set(id, { environmentId: body.environmentId });
        return send(201, { id, createdAt: new Date().toISOString() });
      }
      if (sandboxId && !sandboxes.has(sandboxId)) {
        return send(404, { error: { type: 'not_found', message: 'sandbox not found' } });
      }
      if (sandboxId && !lease && method === 'GET') {
        return send(200, { id: sandboxId, createdAt: new Date().toISOString() });
      }
      if (sandboxId && lease && method === 'POST') {
        return send(200, {
          provider: 'e2b',
          sandboxId,
          providerResourceId: `e2b_${sandboxId}`,
          jwt: `lease-${sandboxId}`,
          wsEndpoint: 'https://e2b.example',
          subprotocol: '',
          expiresAt: '2030-01-01T00:00:00.000Z',
        });
      }
    }

    return send(404, { error: `no route for ${method} ${path}` });
  }

  const server = createServer((req, res) => {
    handle(req, res).catch(error => {
      res.writeHead(500);
      res.end(String(error));
    });
  });

  return {
    server,
    connections,
    sandboxes,
    sshLeases,
    /** The next SSH lease request fails with this proxy error. */
    failNextSshLease(status: number, error: { type: string; message: string }) {
      sshLeaseFailure = { status, error };
    },
    /** The end user finishes signing in to the provider. */
    completeSignIn(connectionId: string) {
      connections.get(connectionId)!.status = 'active';
    },
  };
}

type CommandsFactory = NonNullable<PlatformSandboxOptions['e2bCommandsFactory']>;

/** A commands API that completes each command with `run`'s result, as E2B would. */
function commandsFromRuns(
  run: (
    lease: Parameters<CommandsFactory>[0],
    options: { command: string; env?: Record<string, string> },
  ) => Promise<{ exitCode: number; stdout: string; stderr: string }>,
): CommandsFactory {
  let nextPid = 100;
  return lease => ({
    async run(command, opts) {
      const env = opts.envs && Object.keys(opts.envs).length > 0 ? opts.envs : undefined;
      const result = run(lease, { command, ...(env && { env }) });
      let exitCode: number | undefined;
      return {
        pid: nextPid++,
        get exitCode() {
          return exitCode;
        },
        async wait() {
          const r = await result;
          if (r.stdout) opts.onStdout?.(r.stdout);
          if (r.stderr) opts.onStderr?.(r.stderr);
          exitCode = r.exitCode;
          if (r.exitCode !== 0) throw Object.assign(new Error(`exit status ${r.exitCode}`), { exitCode: r.exitCode });
          return { exitCode: 0 };
        },
      };
    },
    list: async () => [],
    connect: async pid => {
      throw new Error(`process ${pid} not found`);
    },
    kill: async () => false,
    sendStdin: async () => {},
  });
}

/**
 * E2B, which the SDK reaches with the lease the proxy mints: runs `echo` commands and records each
 * lease's token, so the test can see which sandbox it hit.
 */
function e2b() {
  const leases: string[] = [];
  const run = commandsFromRuns(async (lease, { command }) => {
    leases.push(lease.jwt);
    const output = command.match(/echo (.*)$/)?.[1]?.replace(/'/g, '') ?? '';
    return { exitCode: 0, stdout: `${output}\n`, stderr: '' };
  });
  return { run, leases };
}

describe('MastraPlatform services', () => {
  let services: ReturnType<typeof platformServices>;
  let baseUrl: string;

  beforeAll(async () => {
    services = platformServices();
    await new Promise<void>(resolve => services.server.listen(0, '127.0.0.1', resolve));
    const address = services.server.address();
    if (!address || typeof address === 'string') throw new Error('Expected a TCP port');
    baseUrl = `http://127.0.0.1:${address.port}`;
  });

  afterAll(async () => {
    await new Promise<void>(resolve => services.server.close(() => resolve()));
  });

  beforeEach(() => {
    vi.stubEnv('MASTRA_INTEGRATIONS_API_URL', baseUrl);
    vi.stubEnv('MASTRA_WORKSPACE_PROXY_URL', baseUrl);
    // A stale provider setting must not move sandboxes off E2B.
    vi.stubEnv('SANDBOX_PROVIDER', 'railway');
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  const platform = () => new MastraPlatform({ accessToken: TOKEN, projectId: PROJECT_ID, apiUrl: baseUrl });

  describe('connect', () => {
    it('connects an end user account that only that end user can see and remove', async () => {
      const { connect } = platform();
      const user1 = connect.withResource('user-1');
      const user2 = connect.withResource('user-2');

      expect((await connect.listIntegrations()).map(i => i.id)).toEqual(['github']);

      const session = await user1.createConnectSession('github');
      // An end user's link is fetched separately, and only by that end user.
      expect(session).toMatchObject({ integrationId: 'github', connectUrl: null });
      expect(await user1.getConnectUrl(session.connectionId)).toMatchObject({
        connectUrl: `https://connect.example/${session.connectionId}`,
      });
      await expect(user2.getConnectUrl(session.connectionId)).rejects.toMatchObject({ code: 'connection_not_found' });

      // Pending until the end user signs in at the link.
      expect((await user1.listConnections()).map(c => c.id)).toEqual(['conn_shared']);
      services.completeSignIn(session.connectionId);

      expect((await user1.listConnections()).map(c => c.id).sort()).toEqual([session.connectionId, 'conn_shared']);
      expect((await user2.listConnections()).map(c => c.id)).toEqual(['conn_shared']);
      expect((await connect.listConnections()).map(c => c.id)).toEqual(['conn_shared']);

      await expect(user2.disconnect(session.connectionId)).rejects.toMatchObject({
        name: 'MastraConnectError',
        status: 404,
      });
      await user1.disconnect(session.connectionId);
      expect((await user1.listConnections()).map(c => c.id)).toEqual(['conn_shared']);
    });

    it('fails with the service status when the token is rejected', async () => {
      const { connect } = new MastraPlatform({ accessToken: 'wrong', projectId: PROJECT_ID });
      const error = await connect.listIntegrations().catch(e => e);
      expect(error).toBeInstanceOf(MastraConnectError);
      expect(error.status).toBe(401);
    });
  });

  describe('memory', () => {
    it("reads and writes an end user's threads with the project token", async () => {
      const memory = platform().getMemory({ instanceId: 'mem_1', apiUrl: baseUrl });

      const thread = await memory.client.createThread({ resourceId: 'user-1', title: 'Billing' });
      await memory.client.saveMessages(thread.id, {
        resourceId: 'user-1',
        messages: [{ id: 'msg_1', role: 'user', content: 'Where is my invoice?' } as never],
      });

      expect((await memory.client.listThreads({ resourceId: 'user-1' })).threads.map(t => t.title)).toEqual([
        'Billing',
      ]);
      expect((await memory.client.listMessages(thread.id)).messages).toMatchObject([
        { id: 'msg_1', content: 'Where is my invoice?' },
      ]);
    });

    it("uses the project's own credentials even when handed another client", async () => {
      const elsewhere = new MastraPlatform({ accessToken: 'wrong', projectId: 'proj_other' }).getMemory({
        instanceId: 'mem_1',
        apiUrl: baseUrl,
      });
      // @ts-expect-error a project's memory can't take a client made for another project
      const memory = platform().getMemory({ instanceId: 'mem_1', apiUrl: baseUrl, client: elsewhere.client });

      expect(memory.client).not.toBe(elsewhere.client);
      await expect(memory.client.listThreads({ resourceId: 'user-1' })).resolves.toBeDefined();
    });
  });

  it('keeps every project service usable when SANDBOX_PROVIDER is not a provider', async () => {
    vi.stubEnv('SANDBOX_PROVIDER', 'nope');
    const project = platform();
    expect(project.browsers).toBeDefined();
    await expect(project.connect.listIntegrations()).resolves.toHaveLength(1);
  });

  describe('knowledge', () => {
    it("reads the instance's pages with the project token", async () => {
      const knowledge = platform().getKnowledge({ instanceId: 'kn_1', apiUrl: baseUrl });
      const store = await knowledge.getStorage();
      expect(await store!.listPages({ read: 'all' })).toEqual({ pages: [{ id: 'page_1', title: 'Refunds' }] });
    });
  });

  describe('filesystems', () => {
    it('reads and writes a provisioned file system through a Workspace', async () => {
      const filesystem = await platform().getFilesystem('fs_ready');
      expect(filesystem).toBeInstanceOf(MastraFilesystem);

      await filesystem.writeFile('/docs/refunds.md', 'Refunds are issued to the original card within 5 days.');
      await filesystem.writeFile('/docs/invoices.md', 'Invoices live under Billing > Invoices.');
      expect(await filesystem.readFile('/docs/refunds.md', { encoding: 'utf-8' })).toContain('original card');

      const workspace = new Workspace({ filesystem, bm25: true, autoIndexPaths: ['/docs'] });
      await workspace.init();
      const [top] = await workspace.search('where are my invoices');
      expect(top?.id).toBe('/docs/invoices.md');
    });

    it('refuses a file system that is still provisioning', async () => {
      await expect(platform().getFilesystem('fs_new')).rejects.toThrow('File system fs_new is provisioning');
      await expect(platform().getFilesystem('fs_missing')).rejects.toMatchObject({ status: 404 });
    });
  });

  describe('sandboxes', () => {
    it('starts a sandbox in the environment and runs commands in it', async () => {
      const provider = e2b();
      const sandbox = await platform().createSandbox({ environmentId: 'env_1', e2bCommandsFactory: provider.run });

      expect(sandbox.status).toBe('running');
      expect(services.sandboxes.get(sandbox.sandboxId!)).toEqual({ environmentId: 'env_1' });

      const result = await sandbox.executeCommand('echo', ['hello']);
      expect(result).toMatchObject({ success: true, exitCode: 0, stdout: 'hello\n' });
      expect(provider.leases).toEqual([`lease-${sandbox.sandboxId}`]);
    });

    it("lists an environment's sandboxes all at once or a page at a time", async () => {
      const ids = Array.from({ length: 7 }, (_, i) => `sbx_page_${i}`);
      for (const id of ids) services.sandboxes.set(id, { environmentId: 'env_pages' });
      const newest = [...ids].reverse();
      const { sandboxes } = platform();

      expect((await sandboxes.list('env_pages')).map(s => s.id)).toEqual(newest);

      const first = await sandboxes.listPage('env_pages');
      expect(first).toMatchObject({ page: 1, hasMore: true, total: 7 });
      expect(first.sandboxes.map(s => s.id)).toEqual(newest.slice(0, 5));
      const second = await sandboxes.listPage('env_pages', { page: 2 });
      expect(second).toMatchObject({ page: 2, hasMore: false, total: 7 });
      expect(second.sandboxes.map(s => s.id)).toEqual(newest.slice(5));
      await expect(sandboxes.listPage('env_pages', { page: 1.5 })).rejects.toThrow('page must be a positive integer');
      await expect(sandboxes.listPage('env_pages', { signal: AbortSignal.abort() })).rejects.toMatchObject({
        name: 'AbortError',
      });
    });

    it('reattaches to an existing sandbox by id', async () => {
      const first = await platform().createSandbox({ environmentId: 'env_1' });
      const sandboxCount = services.sandboxes.size;

      const provider = e2b();
      const again = await platform().createSandbox({ sandboxId: first.sandboxId, e2bCommandsFactory: provider.run });

      expect(again.sandboxId).toBe(first.sandboxId);
      expect(services.sandboxes.size).toBe(sandboxCount);
      expect((await again.executeCommand('echo', ['back'])).stdout).toBe('back\n');
    });

    it('reconnects to a saved sandbox', async () => {
      const first = await platform().createSandbox({ environmentId: 'env_1' });
      const sandboxCount = services.sandboxes.size;

      const provider = e2b();
      const again = await platform().getSandbox(first.sandboxId!, { e2bCommandsFactory: provider.run });

      expect(again.sandboxId).toBe(first.sandboxId);
      expect(services.sandboxes.size).toBe(sandboxCount);
      expect((await again.executeCommand('echo', ['back'])).stdout).toBe('back\n');
    });

    it('runs a command through the Platform', async () => {
      services.sandboxes.set('sbx_e2b', { environmentId: 'env_1' });
      const dir = mkdtempSync(join(tmpdir(), 'platform-exec-'));

      const result = await platform().sandboxes.exec('sbx_e2b', 'echo "$GREETING from $(basename "$PWD")"; exit 3', {
        cwd: dir,
        env: { GREETING: 'hi' },
      });
      expect(result).toEqual({
        exitCode: 3,
        stdout: `hi from ${dir.split('/').at(-1)}\n`,
        stderr: '',
        timedOut: false,
        truncated: false,
      });

      const missing = await platform().sandboxes.exec('sbx_e2b', 'pwd', { cwd: join(dir, "it's not here") });
      expect(missing.exitCode).toBe(1);
      expect(missing.stdout).toBe('');

      const slow = await platform().sandboxes.exec('sbx_e2b', 'sleep 5', { timeoutSeconds: 0.5 });
      expect(slow).toMatchObject({ exitCode: null, timedOut: true });
    });

    it('fails rather than starting a new sandbox when the saved one is gone', async () => {
      const sandboxCount = services.sandboxes.size;
      await expect(platform().getSandbox('sbx_gone', { environmentId: 'env_1' })).rejects.toThrow();
      expect(services.sandboxes.size).toBe(sandboxCount);
    });

    it('refuses to reconnect without a sandbox id instead of starting a new sandbox', async () => {
      const sandboxCount = services.sandboxes.size;
      await expect(platform().getSandbox('', { environmentId: 'env_1' })).rejects.toThrow('sandboxId is required');
      expect(services.sandboxes.size).toBe(sandboxCount);
    });

    it('leases SSH access to a sandbox by authorizing a public key', async () => {
      services.sandboxes.set('sbx_ssh', { environmentId: 'env_1' });
      const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderKeyForTests workstation';

      const lease = await platform().sandboxes.createSshLease('sbx_ssh', { publicKey });

      expect(services.sshLeases).toEqual([{ sandboxId: 'sbx_ssh', publicKey }]);
      expect(lease).toEqual({
        provider: 'e2b',
        sandboxId: 'sbx_ssh',
        providerResourceId: 'e2b_sbx_ssh',
        url: 'wss://proxy.example/tunnel/sbx_ssh',
        headers: { 'x-sandbox-port-key': 'port-key-1' },
        user: 'user',
        expiresAt: '2030-01-01T00:00:00.000Z',
      });
    });

    it('surfaces the proxy error when a key is malformed or SSH is not available', async () => {
      services.sandboxes.set('sbx_ssh_err', { environmentId: 'env_1' });
      const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderKeyForTests workstation';
      const { sandboxes } = platform();
      const leased = services.sshLeases.length;

      await expect(sandboxes.createSshLease('sbx_ssh_err', { publicKey: 'not a key' })).rejects.toMatchObject({
        name: 'PlatformApiError',
        status: 400,
        code: 'invalid_request',
      });

      services.failNextSshLease(501, { type: 'ssh_unsupported', message: 'SSH is not available for e2b sandboxes' });
      await expect(sandboxes.createSshLease('sbx_ssh_err', { publicKey })).rejects.toMatchObject({
        status: 501,
        code: 'ssh_unsupported',
      });

      services.failNextSshLease(409, {
        type: 'ssh_unavailable',
        message: 'This sandbox was created from an image without SSH. Create a new sandbox to use SSH.',
      });
      await expect(sandboxes.createSshLease('sbx_ssh_err', { publicKey })).rejects.toMatchObject({
        status: 409,
        code: 'ssh_unavailable',
      });

      await expect(sandboxes.createSshLease('sbx_missing', { publicKey })).rejects.toMatchObject({ status: 404 });
      expect(services.sshLeases.length).toBe(leased);
    });

    it('stops a lease request at its signal', async () => {
      services.sandboxes.set('sbx_ssh_abort', { environmentId: 'env_1' });
      const publicKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIPlaceholderKeyForTests workstation';
      const leased = services.sshLeases.length;
      await expect(
        platform().sandboxes.createSshLease('sbx_ssh_abort', { publicKey, signal: AbortSignal.abort() }),
      ).rejects.toMatchObject({ name: 'AbortError' });
      expect(services.sshLeases.length).toBe(leased);
    });
  });
});
