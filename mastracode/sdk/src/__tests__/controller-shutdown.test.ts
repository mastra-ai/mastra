import { randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Mastra } from '@mastra/core/mastra';
import { RequestContext } from '@mastra/core/request-context';
import { Workspace } from '@mastra/core/workspace';
import { DuckDBStore } from '@mastra/duckdb';
import { GithubSignals } from '@mastra/github-signals';
import { LibSQLStore, LibSQLVector } from '@mastra/libsql';
import { Observability } from '@mastra/observability';
import { PgVector } from '@mastra/pg';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createMastraCode, mountAgentControllerOnMastra, wireSessionConcerns } from '../index.js';
import { ThreadScheduler } from '../schedules/index.js';
import { resetSessionRegistrationsForTesting } from '../utils/maintenance-lock.js';
import type { ResourceNotificationDispatcher } from '../utils/notification-dispatch.js';

vi.setConfig({ testTimeout: 60_000 });

const dispatchers: ResourceNotificationDispatcher[] = [];
vi.mock('../utils/notification-dispatch.js', async importOriginal => {
  const actual = await importOriginal<typeof import('../utils/notification-dispatch.js')>();
  return {
    ...actual,
    createResourceNotificationDispatcher: (...args: Parameters<typeof actual.createResourceNotificationDispatcher>) => {
      const dispatcher = actual.createResourceNotificationDispatcher(...args);
      dispatchers.push(dispatcher);
      return dispatcher;
    },
  };
});

const directories: string[] = [];

/** Whether this process holds a registration that makes `mastracode prune` wait. */
function sessionRegistered() {
  return existsSync(path.join(process.env.MASTRA_APP_DATA_DIR!, 'locks', 'sessions', `${process.pid}.pid`));
}

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  dispatchers.length = 0;
  resetSessionRegistrationsForTesting();
  for (const directory of directories.splice(0)) rmSync(directory, { recursive: true, force: true });
});

function scratch(settings: Record<string, unknown> = {}) {
  const directory = mkdtempSync(path.join(tmpdir(), 'mastracode-shutdown-'));
  directories.push(directory);
  vi.stubEnv('MASTRACODE_SIGNALS_SOCKET_ROOT', path.join(directory, 'sockets'));
  const settingsPath = path.join(directory, 'settings.json');
  writeFileSync(
    settingsPath,
    JSON.stringify({
      signals: { unixSocketPubSub: false, experimentalGithubSignals: true, githubPollIntervalMs: 60_000 },
      ...settings,
    }),
  );
  return { directory, settingsPath };
}

function bootConfig(directory: string, settingsPath: string) {
  return {
    cwd: directory,
    homeDir: directory,
    configDir: '.mastracode-test',
    settingsPath,
    storage: {
      backend: 'libsql',
      isRemote: false,
      url: `file:${path.join(directory, 'mastra.db')}`,
      vectorUrl: `file:${path.join(directory, 'vectors.db')}`,
    },
    disableMcp: true,
    disableHooks: true,
    disableEnvFile: true,
    disablePlugins: true,
  } satisfies Parameters<typeof createMastraCode>[0];
}

function boot(directory: string, settingsPath: string, extra: Parameters<typeof createMastraCode>[0] = {}) {
  return createMastraCode({ ...bootConfig(directory, settingsPath), ...extra });
}

type Server = Awaited<ReturnType<typeof mountAgentControllerOnMastra>>;

/** Run a tool the way an agent on that thread would. */
async function callTool(server: Server, name: string, input: object, agent: object) {
  const tools = await server.codeAgent.listTools({ requestContext: new RequestContext() });
  const tool = (tools as Record<string, { execute: (...args: unknown[]) => Promise<{ content: string }> }>)[name]!;
  return (await tool.execute(input, { agent })).content;
}

/** Fake the clock, and return a function that moves it to the next 5m fire and lists what was delivered where. */
function collectFires(server: Server) {
  const sent: string[] = [];
  vi.spyOn(server.codeAgent, 'sendSignal').mockImplementation(((
    signal: { contents: unknown },
    target: { threadId: string },
  ) => {
    sent.push(`${signal.contents} on ${target.threadId}`);
    return { accepted: Promise.resolve({ action: 'wake' }) };
  }) as never);
  // The real timer, for waiting on database work while the clock is faked.
  const wait = setTimeout;
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
  return async (count: number) => {
    sent.length = 0;
    await vi.advanceTimersByTimeAsync(300_000 - (Date.now() % 300_000));
    const deadline = performance.now() + 15_000;
    while (sent.length < count && performance.now() < deadline) await new Promise(resolve => wait(resolve, 20));
    // Leave time for a delivery that shouldn't happen to show up.
    await new Promise(resolve => wait(resolve, 200));
    return [...sent].sort();
  };
}

describe('shutdown() on an embedded controller', () => {
  it('stops every loop the boot started and closes the storage and vector it opened', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const vectorClose = vi.spyOn(LibSQLVector.prototype, 'close');
    const schedulerStop = vi.spyOn(ThreadScheduler.prototype, 'stop');
    const stopPolling = vi.spyOn(GithubSignals.prototype, 'stopAllPolling');

    const code = await boot(directory, settingsPath);
    expect(dispatchers).toHaveLength(1);
    expect(dispatchers[0]!.running).toBe(true);
    expect(sessionRegistered()).toBe(true);
    const thread = await code.session.thread.create();
    const threadLock = path.join(process.env.MASTRA_APP_DATA_DIR!, 'locks', `${thread.id}.lock`);
    expect(existsSync(threadLock)).toBe(true);
    stopPolling.mockClear();

    await code.shutdown();

    // Another process can take the thread right away.
    expect(existsSync(threadLock)).toBe(false);

    expect(dispatchers[0]!.running).toBe(false);
    expect(schedulerStop).toHaveBeenCalled();
    expect(stopPolling).toHaveBeenCalled();
    expect(await code.controller.getSession(code.session.identity.getId())).toBeUndefined();
    expect(storeClose).toHaveBeenCalledOnce();
    expect(vectorClose).toHaveBeenCalledOnce();
    expect(sessionRegistered()).toBe(false);
  });

  it('keeps the thread schedules in the schedule storage for the next start, and drops them with the thread', async () => {
    const { directory, settingsPath } = scratch();
    const code = await boot(directory, settingsPath);
    const thread = await code.session.thread.create();
    const schedule = await code.threadScheduler!.create(
      { prompt: 'check the build', trigger: { kind: 'every', interval: { ms: 3_600_000, label: '1h' } } },
      { threadId: thread.id, resourceId: code.session.identity.getResourceId() },
    );
    await code.shutdown();

    const store = new LibSQLStore({ id: 'inspect', url: `file:${path.join(directory, 'mastra.db')}` });
    const stored = async () =>
      (await store.getStore('schedules'))!.listDueSchedules(Number.MAX_SAFE_INTEGER, 10, { tenants: true });
    expect(await stored()).toMatchObject([{ id: schedule.id }]);

    const next = await boot(directory, settingsPath);
    await next.session.thread.switch({ threadId: thread.id });
    expect(await next.threadScheduler!.list()).toMatchObject([{ id: schedule.id, prompt: 'check the build' }]);
    await next.session.thread.delete({ threadId: thread.id });
    await vi.waitFor(async () => expect(await stored()).toEqual([]));
    await next.shutdown();
    await store.close();
  });

  it('keeps and runs the schedules of every open session of a server across restarts', async () => {
    const { directory, settingsPath } = scratch();
    const serve = () => mountAgentControllerOnMastra({ ...bootConfig(directory, settingsPath), scheduleTools: true });
    const server = await serve();
    const threads: Record<string, { threadId: string; resourceId: string }> = {};
    for (const id of ['a', 'b']) {
      const session = await server.controller.createSession({ id, resourceId: id });
      threads[id] = { threadId: session.thread.getId()!, resourceId: id };
      const trigger = { kind: 'every', interval: '5m' };
      const created = await callTool(server, 'schedule_create', { trigger, prompt: `check ${id}` }, threads[id]);
      expect(created).toMatch(/^Created schedule /);
    }
    const listed = await callTool(server, 'schedule_list', {}, threads.a!);
    expect(listed).toContain('check a');
    expect(listed).not.toContain('check b');
    await server.shutdown();

    const next = await serve();
    const fires = collectFires(next);
    try {
      await next.controller.createSession({ id: 'a', ...threads.a! });
      expect(await callTool(next, 'schedule_list', {}, threads.a!)).toContain('check a');
      expect(await fires(1)).toEqual([`check a on ${threads.a!.threadId}`]);
      await next.controller.createSession({ id: 'b', ...threads.b! });
      expect(await fires(2)).toEqual([`check a on ${threads.a!.threadId}`, `check b on ${threads.b!.threadId}`]);
      await next.controller.deleteSession({ sessionId: 'a' });
      expect(await fires(1)).toEqual([`check b on ${threads.b!.threadId}`]);
    } finally {
      vi.useRealTimers();
      await next.shutdown();
    }
  });

  it("keeps a closed session's schedules until the server exits when the store has no per-thread schedules", async () => {
    const { directory, settingsPath } = scratch();
    const storage = new LibSQLStore({ id: 'no-partitions', url: `file:${path.join(directory, 'mastra.db')}` });
    vi.spyOn((await storage.getStore('schedules'))!, 'forTenant').mockImplementation(() => {
      throw new Error('not supported');
    });
    const server = await mountAgentControllerOnMastra({
      ...bootConfig(directory, settingsPath),
      storage,
      storageBackend: 'libsql',
      scheduleTools: true,
    });
    const fires = collectFires(server);
    try {
      const threads: Record<string, { threadId: string; resourceId: string }> = {};
      // The third session shares the first one's resource, on a thread of its own.
      for (const [id, resourceId] of [
        ['a', 'a'],
        ['b', 'b'],
        ['c', 'a'],
      ] as const) {
        const session = await server.controller.createSession({ id, resourceId });
        threads[id] = { threadId: (await session.thread.create()).id, resourceId };
        expect(server.getThreadScheduler(session)!.persistent).toBe(false);
        const input = { trigger: { kind: 'every', interval: '5m' }, prompt: `check ${id}` };
        expect(await callTool(server, 'schedule_create', input, threads[id])).toMatch(/^Created schedule /);
      }
      const fired = (...ids: string[]) => ids.map(id => `check ${id} on ${threads[id]!.threadId}`);
      const expectOwnSchedulesOnly = async (...ids: string[]) => {
        for (const id of ids) {
          const listed = await callTool(server, 'schedule_list', {}, threads[id]!);
          expect(listed.match(/check \w/g)).toEqual([`check ${id}`]);
        }
      };
      await expectOwnSchedulesOnly('a', 'b', 'c');
      expect(await fires(3)).toEqual(fired('a', 'b', 'c'));

      await server.controller.deleteSession({ sessionId: 'a' });
      await expectOwnSchedulesOnly('b', 'c');
      expect(await fires(2)).toEqual(fired('b', 'c'));

      await server.controller.createSession({ id: 'a', ...threads.a! });
      await expectOwnSchedulesOnly('a', 'b', 'c');
      expect(await fires(3)).toEqual(fired('a', 'b', 'c'));
    } finally {
      vi.useRealTimers();
      await server.shutdown();
      await storage.close();
    }
  });

  it('is idempotent and safe to call concurrently', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const vectorClose = vi.spyOn(LibSQLVector.prototype, 'close');
    const other = await boot(directory, settingsPath);
    const code = await boot(directory, settingsPath);

    await Promise.all([code.shutdown(), code.shutdown()]);
    await code.shutdown();

    expect(storeClose).toHaveBeenCalledOnce();
    expect(vectorClose).toHaveBeenCalledOnce();
    // The other controller's registration must survive this one's teardown.
    expect(sessionRegistered()).toBe(true);
    await other.shutdown();
    expect(sessionRegistered()).toBe(false);
  });

  it('leaves the storage, vector store and pubsub the caller passed in open', async () => {
    const { directory, settingsPath } = scratch();
    const storage = new LibSQLStore({ id: 'caller-storage', url: `file:${path.join(directory, 'caller.db')}` });
    const vector = new LibSQLVector({ id: 'caller-vector', url: `file:${path.join(directory, 'caller-vectors.db')}` });
    const { EventEmitterPubSub } = await import('@mastra/core/events');
    const pubsub = new EventEmitterPubSub();
    const storageClose = vi.spyOn(storage, 'close');
    const vectorClose = vi.spyOn(vector, 'close');
    const pubsubClose = vi.spyOn(pubsub, 'close');

    const code = await boot(directory, settingsPath, { storage, storageBackend: 'libsql', vector, pubsub });
    await code.shutdown();

    expect(storageClose).not.toHaveBeenCalled();
    expect(vectorClose).not.toHaveBeenCalled();
    expect(pubsubClose).not.toHaveBeenCalled();
    expect(await storage.getStore('memory')).toBeDefined();
    await storage.close();
    await vector.close();
  });

  it('stops waiting for a stalled notification dispatch after the given timeout', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const code = await boot(directory, settingsPath);
    dispatchers[0]!.stop = () => new Promise<void>(() => {});

    await code.shutdown({ notificationDispatchTimeoutMs: 20 });

    expect(storeClose).toHaveBeenCalledOnce();
  });

  it('releases everything else when one step fails, then reports the failure', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const vectorClose = vi.spyOn(LibSQLVector.prototype, 'close');
    const failure = new Error('dispatch lease release failed');
    const code = await boot(directory, settingsPath);
    dispatchers[0]!.stop = async () => {
      // Storage must still be open while dispatch drains.
      expect(storeClose).not.toHaveBeenCalled();
      throw failure;
    };

    await expect(code.shutdown()).rejects.toMatchObject({ errors: [failure] });

    expect(storeClose).toHaveBeenCalledOnce();
    expect(vectorClose).toHaveBeenCalledOnce();
    expect(sessionRegistered()).toBe(false);
  });

  it('still closes the storage it opened when Mastra.shutdown() fails', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const failure = new Error('observability flush failed');
    vi.spyOn(Mastra.prototype, 'shutdown').mockRejectedValue(failure);
    const code = await boot(directory, settingsPath);

    await expect(code.shutdown()).rejects.toMatchObject({ errors: expect.arrayContaining([failure]) });

    expect(storeClose).toHaveBeenCalled();
  });

  it('stops every timer and interval the boot started', async () => {
    const { directory, settingsPath } = scratch();
    const timers = () => process.getActiveResourcesInfo().filter(kind => kind === 'Timeout').length;
    const before = timers();
    // Background loops use unref'd intervals, which getActiveResourcesInfo() does not report.
    const intervals = new Set<unknown>();
    const setIntervalSpy = vi.spyOn(globalThis, 'setInterval');
    const clearIntervalSpy = vi.spyOn(globalThis, 'clearInterval');

    for (let cycle = 0; cycle < 3; cycle++) {
      const code = await boot(directory, settingsPath, { disableGithubSignals: true });
      await code.session.thread.create();
      await code.shutdown();
    }
    for (const { value } of setIntervalSpy.mock.results) intervals.add(value);
    for (const [cleared] of clearIntervalSpy.mock.calls) intervals.delete(cleared);

    expect(intervals.size).toBe(0);
    // A one-shot timer that was pending before the boot may have fired since, so the count can only drop.
    expect(timers()).toBeLessThanOrEqual(before);
  });

  it('closes the local tracing store and stops workspaces when the caller passed in storage', async () => {
    const { directory, settingsPath } = scratch({ observability: { localTracing: true } });
    const storage = new LibSQLStore({ id: 'caller-storage', url: `file:${path.join(directory, 'caller.db')}` });
    const duckClose = vi.spyOn(DuckDBStore.prototype, 'close');
    const workspaceStop = vi.spyOn(Workspace.prototype, 'stop');
    // The exporters' final flush writes to DuckDB, so it must still be open when observability shuts down.
    const observabilityShutdown = Observability.prototype.shutdown;
    vi.spyOn(Observability.prototype, 'shutdown').mockImplementation(async function (this: Observability) {
      await new Promise(resolve => setTimeout(resolve, 20));
      expect(duckClose).not.toHaveBeenCalled();
      return observabilityShutdown.call(this);
    });

    const code = await boot(directory, settingsPath, { storage, storageBackend: 'libsql' });
    // An agent run registers the workspace it resolves on the Mastra (Agent.getWorkspace); do the same here.
    const workspace = await code.session.getWorkspace();
    const mastra = code.controller.getMastra()!;
    if (workspace && !mastra.getWorkspaceById(workspace.id, { optional: true })) mastra.addWorkspace(workspace);
    const workspaces = Object.keys(mastra.listWorkspaces());
    expect(workspaces.length).toBeGreaterThan(0);
    await code.shutdown();

    expect(duckClose).toHaveBeenCalledOnce();
    expect(workspaceStop).toHaveBeenCalledTimes(workspaces.length);
    expect(code.controller.getMastra()!.listWorkspaces()).toEqual({});
    await storage.close();
  });

  it.each([
    ['storage it opened', 'finishes', false],
    ['storage it opened', 'fails', false],
    ['storage passed in by the caller', 'finishes', true],
    ['storage passed in by the caller', 'fails', true],
  ] as const)(
    'does not start or report GitHub polling still starting at shutdown, with %s, when its thread lookup %s',
    async (_, lookup, callerStorage) => {
      const { directory, settingsPath } = scratch();
      const startPolling = vi.spyOn(GithubSignals.prototype, 'startPollingForThread');
      const warn = vi.spyOn(console, 'warn');
      const storage = callerStorage
        ? new LibSQLStore({ id: 'caller-storage', url: `file:${path.join(directory, 'caller.db')}` })
        : undefined;
      const code = await boot(directory, settingsPath, storage ? { storage, storageBackend: 'libsql' } : {});

      let releaseList!: () => void;
      const listGate = new Promise<void>(resolve => (releaseList = resolve));
      const list = code.session.thread.list.bind(code.session.thread);
      vi.spyOn(code.session.thread, 'list').mockImplementation(async (...args) => {
        await listGate;
        if (lookup === 'fails') throw new Error('storage is closing');
        return list(...args);
      });
      startPolling.mockClear();

      // Creating a thread starts polling without awaiting it; that start now waits on the gated lookup.
      await code.session.thread.create();
      const shutdown = code.shutdown();
      releaseList();
      await shutdown;

      expect(startPolling).not.toHaveBeenCalled();
      expect(warn).not.toHaveBeenCalledWith('Failed to start GitHub PR polling:', expect.anything());
      await storage?.close();
    },
  );
});

describe('shutdown() on a controller mounted on a Mastra the caller built', () => {
  it('closes the storage Mastra Code opened and leaves the caller Mastra running', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const vectorClose = vi.spyOn(LibSQLVector.prototype, 'close');
    const mastra = new Mastra({});
    const mastraShutdown = vi.spyOn(mastra, 'shutdown');
    const stopWorkers = vi.spyOn(mastra, 'stopWorkers');

    const mounted = await mountAgentControllerOnMastra({ ...bootConfig(directory, settingsPath), mastra });
    await mounted.shutdown();

    expect(storeClose).toHaveBeenCalledOnce();
    expect(vectorClose).toHaveBeenCalledOnce();
    expect(mastraShutdown).not.toHaveBeenCalled();
    expect(stopWorkers).not.toHaveBeenCalled();
    expect(sessionRegistered()).toBe(false);
    await mastra.shutdown();
  });
});

describe('createSession() while shutdown() runs', () => {
  it('is refused, and a creation already under way is torn down with the rest', async () => {
    const { directory, settingsPath } = scratch();
    const storeClose = vi.spyOn(LibSQLStore.prototype, 'close');
    const code = await boot(directory, settingsPath);
    const thread = await code.session.thread.create();
    const threadLock = path.join(process.env.MASTRA_APP_DATA_DIR!, 'locks', `${thread.id}.lock`);
    const resourceId = code.session.identity.getResourceId();

    // A client asks for the thread again after teardown freed it, before storage closes.
    let creation: Promise<unknown> | undefined;
    const destroy = code.controller.destroy.bind(code.controller);
    vi.spyOn(code.controller, 'destroy').mockImplementationOnce(async () => {
      expect(storeClose).not.toHaveBeenCalled();
      creation = code.controller.createSession({ resourceId, threadId: thread.id });
      await expect(creation).rejects.toThrow('Mastra Code is shutting down');
      return destroy();
    });

    await code.shutdown();

    expect(creation).toBeDefined();
    await expect(code.controller.createSession({ resourceId })).rejects.toThrow('Mastra Code is shutting down');
    expect(existsSync(threadLock)).toBe(false);
  });

  it('waits for a creation that started before shutdown() and tears its session down', async () => {
    const { directory, settingsPath } = scratch();
    const code = await boot(directory, settingsPath);
    const resourceId = code.session.identity.getResourceId();
    await code.controller.deleteSession({ sessionId: code.session.identity.getId() });

    const creation = code.controller.createSession({ resourceId });
    await code.shutdown();

    await expect(creation).rejects.toThrow('Mastra Code is shutting down');
    expect(sessionRegistered()).toBe(false);
  });

  it('reports a failure to tear down a session whose creation raced shutdown()', async () => {
    const { directory, settingsPath } = scratch();
    const code = await boot(directory, settingsPath);
    const resourceId = code.session.identity.getResourceId();
    const failure = new Error('lock release failed');
    vi.spyOn(code.controller, 'deleteSession').mockRejectedValueOnce(failure);

    const creation = code.controller.createSession({ resourceId });
    await expect(code.shutdown()).rejects.toMatchObject({ errors: expect.arrayContaining([failure]) });
    await expect(creation).rejects.toThrow('Mastra Code is shutting down');
  });

  it('waits for a session deletion another caller already started', async () => {
    const { directory, settingsPath } = scratch();
    const code = await boot(directory, settingsPath);
    let deletionFinished = false;
    const release = code.session.thread.clearAndReleaseLock.bind(code.session.thread);
    vi.spyOn(code.session.thread, 'clearAndReleaseLock').mockImplementation(async () => {
      await new Promise(resolve => setTimeout(resolve, 500));
      await release();
      deletionFinished = true;
    });
    const close = LibSQLStore.prototype.close;
    const deletionFinishedAtClose: boolean[] = [];
    vi.spyOn(LibSQLStore.prototype, 'close').mockImplementation(async function (this: LibSQLStore) {
      deletionFinishedAtClose.push(deletionFinished);
      return close.call(this);
    });

    const deletion = code.controller.deleteSession({ sessionId: code.session.identity.getId() });
    await code.shutdown();

    expect(deletionFinishedAtClose).toContain(true);
    expect(deletionFinishedAtClose).not.toContain(false);
    await expect(deletion).resolves.toBe(true);
  });
});

const pgUrl = process.env.MASTRACODE_TEST_PG_URL;

describe.skipIf(!pgUrl)('shutdown() using Postgres', () => {
  // Tags the connections under test with a unique application_name and counts only those backends through
  // PostgreSQL itself, so a broken probe fails rather than reading as zero and other clients do not count.
  const probe = async () => {
    // Under the 63 bytes PostgreSQL keeps of an application_name.
    const appName = `mastracode-shutdown-under-test-${randomUUID().slice(0, 8)}`;
    const tagged = new URL(pgUrl!);
    tagged.searchParams.set('application_name', appName);
    const url = new URL(pgUrl!);
    url.searchParams.set('application_name', 'mastracode-shutdown-probe');
    const vector = new PgVector({ id: 'shutdown-probe', connectionString: url.toString() });
    return {
      connectionString: tagged.toString(),
      count: async () => {
        const { rows } = await vector.pool.query<{ count: number }>(
          `SELECT count(*)::int AS count FROM pg_stat_activity
           WHERE datname = current_database() AND backend_type = 'client backend' AND application_name = $1`,
          [appName],
        );
        return rows[0]!.count;
      },
      close: () => vector.disconnect(),
    };
  };

  it('leaves no connection open after each boot and shutdown', async () => {
    const { directory, settingsPath } = scratch();
    const backends = await probe();
    try {
      const counts: number[] = [];
      for (let cycle = 0; cycle < 3; cycle++) {
        const code = await boot(directory, settingsPath, {
          storage: { backend: 'pg', connectionString: backends.connectionString },
        });
        expect(code.storageWarning).toBeUndefined();
        await code.session.thread.create();
        expect(await backends.count()).toBeGreaterThan(0);
        await code.shutdown();
        counts.push(await backends.count());
      }
      expect(counts).toEqual([0, 0, 0]);
    } finally {
      await backends.close();
    }
  });

  it('leaves no connection open after shutdown() of a mount whose Mastra it built', async () => {
    const { directory, settingsPath } = scratch();
    const backends = await probe();
    try {
      const mounted = await mountAgentControllerOnMastra({
        ...bootConfig(directory, settingsPath),
        storage: { backend: 'pg', connectionString: backends.connectionString },
      });
      await mounted.controller.createSession({ resourceId: 'shutdown-probe' });
      expect(await backends.count()).toBeGreaterThan(0);
      await mounted.shutdown();
      expect(await backends.count()).toBe(0);
    } finally {
      await backends.close();
    }
  });
});

describe('wireSessionConcerns()', () => {
  it('starts GitHub polling with only the hookManager, githubSignals and setActiveSession it documents', async () => {
    const { directory, settingsPath } = scratch();
    const code = await boot(directory, settingsPath, { disableGithubSignals: true });
    try {
      const thread = await code.session.thread.create();
      const githubSignals = new GithubSignals();
      const startPolling = vi.spyOn(githubSignals, 'startPollingForThread').mockResolvedValue(undefined);

      await wireSessionConcerns({ hookManager: undefined, githubSignals, setActiveSession: () => {} }, code.session);

      await vi.waitFor(() =>
        expect(startPolling).toHaveBeenCalledWith(
          { threadId: thread.id, resourceId: thread.resourceId },
          { pollImmediately: true },
        ),
      );
      githubSignals.stopAllPolling();
    } finally {
      await code.shutdown();
    }
  });
});
