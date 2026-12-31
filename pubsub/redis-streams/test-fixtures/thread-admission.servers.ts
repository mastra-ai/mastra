/**
 * Servers of one deployment for the thread admission tests (COR-1713). Each server is its own OS process running
 * `thread-admission.entry.ts`; the servers of a deployment share a Postgres schema, a Redis key prefix and a directory
 * of hold files, as replicas of one deployment share their stores. Every case gets its own deployment.
 *
 * A turn's model call is held open through files in that directory (`hold-<who>` / `release-<who>`), so orderings are
 * forced rather than timed. Assertions are on what users see: replies, what each model call was shown, what was stored.
 *
 * Requires Postgres at POSTGRES_CONNECTION_STRING and Redis at REDIS_URL (`docker compose up`). A server is
 * `node --import tsx <entry>` with no wrapper process, so `child.kill()` ends it on Linux and Windows alike.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PostgresStore } from '@mastra/pg';
import { expect } from 'vitest';
import type { TestContext } from 'vitest';
import { getFreePort, makeStorageDir, PACKAGE_DIR, REDIS_URL, waitForServerHttp } from './harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/thread-admission.entry.ts');
const POSTGRES = process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';

/** `default-auto` recovers a dead server's turn; use it only where recovery can change the outcome. */
export type Engine = 'default-off' | 'default-auto' | 'evented' | 'plain';
export const ENGINES: Engine[] = ['default-off', 'default-auto', 'evented'];
/** One default engine and evented, for cases where recovery plays no part. */
export const TWO_ENGINES: Engine[] = ['default-off', 'evented'];
/** Also agents that aren't durable, for cases that reach code of their own: start, park, resume, stop and shutdown. */
export const WITH_PLAIN: Engine[] = [...TWO_ENGINES, 'plain'];

/** What the agents' `memory` is, as the environment of every server of a deployment. */
export const MEMORY: Record<string, Record<string, string>> = {
  'an instance': {},
  'a function': { FUNCTION_MEMORY: '1' },
};

/** The lease TTL production uses, for cases about a 15 s recheck the CI's short TTL would hide. */
export const DEFAULT_TTL = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: undefined };

export type ServerEvent = { type: string; at: number; [key: string]: any };

export async function until<T>(
  read: () => T | undefined | false | Promise<T | undefined | false>,
  what: string,
  timeoutMs = 60_000,
) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const value = await read();
    if (value) return value;
    await new Promise(r => setTimeout(r, 50));
  }
  throw new Error(`timed out after ${timeoutMs} ms waiting for ${what}`);
}

export class Server {
  readonly events: ServerEvent[] = [];
  private buffer = '';
  stderr = '';

  constructor(
    readonly label: string,
    readonly proc: ChildProcess,
  ) {
    proc.stdout!.on('data', data => {
      this.buffer += data.toString();
      let newline: number;
      while ((newline = this.buffer.indexOf('\n')) !== -1) {
        const line = this.buffer.slice(0, newline);
        this.buffer = this.buffer.slice(newline + 1);
        try {
          this.events.push(JSON.parse(line));
        } catch {
          // Not a protocol line.
        }
      }
    });
    proc.stderr!.on('data', data => (this.stderr += data.toString()));
    // A command written after the server died fails on the next read, which reports the exit; not here.
    proc.stdin!.on('error', () => {});
  }

  get exited() {
    return this.proc.exitCode !== null || this.proc.signalCode !== null;
  }

  send(cmd: Record<string, unknown>) {
    this.proc.stdin!.write(`${JSON.stringify(cmd)}\n`);
  }

  all(type: string, who?: string) {
    return this.events.filter(event => event.type === type && (who === undefined || event.who === who));
  }

  /** The next event of `type` from now on. Take it before the command that causes it. */
  next(type: string, timeoutMs = 60_000): Promise<ServerEvent> {
    const seen = this.all(type).length;
    return until(
      () => {
        // An answer the server wrote before it exited still counts.
        const event = this.all(type)[seen];
        if (event) return event;
        if (this.exited) throw new Error(`${this.label} exited before "${type}": ${this.stderr.slice(-2000)}`);
        return undefined;
      },
      `${this.label} "${type}"`,
      timeoutMs,
    );
  }

  /** Sends `cmd` and waits for its answer of `type`. */
  async ask(cmd: Record<string, unknown>, type: string, timeoutMs?: number) {
    const answer = this.next(type, timeoutMs);
    this.send(cmd);
    return answer;
  }

  /** SIGKILL: the server gets no chance to clean up, as when its host dies. */
  async kill() {
    if (this.exited) return;
    const exited = new Promise<boolean>(r => this.proc.once('exit', () => r(true)));
    this.proc.kill('SIGKILL');
    let timer: NodeJS.Timeout | undefined;
    const gone = await Promise.race([exited, new Promise<false>(r => (timer = setTimeout(() => r(false), 10_000)))]);
    clearTimeout(timer);
    if (!gone) throw new Error(`${this.label} (pid ${this.proc.pid}) did not exit 10 s after SIGKILL`);
  }

  /** A deploy stops the server: it shuts down and exits. */
  async shutDown() {
    this.send({ cmd: 'shutdown' });
    await until(() => this.exited, `${this.label} to shut down`, 30_000);
  }
}

export type Deployment = Awaited<ReturnType<typeof deployment>>;

/**
 * A deployment for the running test: a thread in a fresh schema and Redis prefix. Its servers are stopped and its
 * schema dropped when the test ends, and no server may have made a thread lease call unless the test says so.
 */
export async function startDeployment(test: TestContext, engine: Engine, env: Record<string, string | undefined> = {}) {
  const d = await deployment(engine, env);
  test.onTestFinished(async ({ task }) => {
    if (task.result?.state === 'fail') console.error(`${task.name}\n${d.diagnostics()}`);
    const threadLeaseCalls = d.events('thread-lease');
    await d.cleanup();
    if (!d.takesThreadLease) expect(threadLeaseCalls).toEqual([]);
  });
  return d;
}

async function deployment(engine: Engine, env: Record<string, string | undefined>) {
  const id = randomUUID().replace(/-/g, '').slice(0, 12);
  const dir = await makeStorageDir('mastra-thread-admission-');
  const schema = `ta_${id}`;
  const thread = { resourceId: `customer-${id}`, threadId: `thread-${id}` };
  const store = new PostgresStore({ id: `ta-${id}`, connectionString: POSTGRES, schemaName: schema });
  await store.init();
  const now = new Date();
  const memory = (await store.getStore('memory'))!;
  const workflows = (await store.getStore('workflows'))!;
  await memory.saveThread({
    thread: {
      id: thread.threadId,
      resourceId: thread.resourceId,
      title: 't',
      metadata: {},
      createdAt: now,
      updatedAt: now,
    },
  });

  const servers: Server[] = [];
  const events = (type: string, who?: string): ServerEvent[] =>
    servers.flatMap(s => s.all(type, who).map(event => ({ ...event, server: s.label }))).sort((a, b) => a.at - b.at);

  return {
    thread,
    store,
    memory,
    workflows,
    events,
    /** Set by a case whose agent is not admitted, so its runs take the thread lease. */
    takesThreadLease: false,
    async server(label: string, extra: Record<string, string | undefined> = {}) {
      const proc = spawn(process.execPath, ['--import', 'tsx', ENTRY], {
        cwd: PACKAGE_DIR,
        env: {
          ...process.env,
          ENGINE: engine,
          POSTGRES,
          SCHEMA: schema,
          REDIS_URL,
          KEY_PREFIX: schema,
          RESOURCE: thread.resourceId,
          THREAD: thread.threadId,
          DIR: dir.dir,
          ...env,
          ...extra,
        },
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      const created = new Server(label, proc);
      servers.push(created);
      await created.next('ready', 120_000);
      return created;
    },
    /** Starts servers labelled `labels` side by side. */
    servers(...labels: string[]) {
      return Promise.all(labels.map(label => this.server(label)));
    },
    /** A server that also serves Mastra's HTTP API, and a call to its route that stops a thread's running turn. */
    async httpServer(label: string, extra: Record<string, string> = {}) {
      const port = await getFreePort();
      const server = await this.server(label, { ...extra, PORT: String(port) });
      await waitForServerHttp(`http://localhost:${port}`);
      const abortRoute = async (body: { resourceId: string; threadId: string }) => {
        const response = await fetch(`http://localhost:${port}/api/agents/support/threads/abort`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body),
          signal: AbortSignal.timeout(30_000),
        });
        return { status: response.status, body: await response.json() };
      };
      return { server, abortRoute };
    },
    hold: (who: string) => writeFileSync(join(dir.dir, `hold-${who}`), ''),
    release: (who: string) => writeFileSync(join(dir.dir, `release-${who}`), ''),
    opened: (who: string) => until(() => events('model-open', who)[0], `a "${who}" model call`),
    closed: (who: string) => until(() => events('model-close', who)[0], `the "${who}" model call to end`),
    /**
     * Whichever came first for turn `who`: the store refused the thread, or its model call opened. Refusals are read
     * from every server because on evented any server's workers may run the turn's steps.
     */
    waitedOrWent: (who: string) =>
      until(
        () =>
          events('admission-refused').length > 0
            ? 'waited'
            : events('model-open', who).length > 0
              ? 'went ahead'
              : undefined,
        `"${who}" to wait or go ahead`,
      ),
    async storedTexts() {
      const { messages } = await memory.listMessages({ threadId: thread.threadId, perPage: false });
      return messages.map(message => `${message.role}:${JSON.stringify(message.content)}`);
    },
    /** How many stored messages contain `text`. */
    async storedCount(text: string, role?: string) {
      const stored = await this.storedTexts();
      return stored.filter(entry => entry.includes(text) && (!role || entry.startsWith(`${role}:`))).length;
    },
    /** Signals stored for the thread that no run has taken yet. */
    pendingSignals: () => memory.listPendingSignals({ threadId: thread.threadId }),
    /** The run the store names as the thread's running turn, or null. */
    threadRun: () => memory.getSignalRun({ threadId: thread.threadId }),
    /** Waits until run `runId`'s claim is no longer live: it ended, parked or its server died and the claim lapsed. */
    claimLapsed: (runId: string, what = `the claim of ${runId} to lapse`) =>
      until(async () => !(await workflows.getRunOwnership({ runId }))?.live, what, 90_000),
    /** The memory fence row of run `runId`. Retention deletes only a retired one. */
    async memoryFence(runId: string) {
      const row = await store.db.one(
        `SELECT generation, "retiredAt" FROM "${schema}".mastra_memory_run_fences WHERE "runId" = $1`,
        [runId],
      );
      return { generation: Number(row.generation), retired: row.retiredAt !== null };
    },
    /** What every server reported, in order, with its exit and the end of its stderr: printed when a case fails. */
    diagnostics() {
      const start = Math.min(...servers.flatMap(s => s.events.map(event => event.at)));
      const quiet = new Set(['thread-lease', 'admission-refused']);
      return [
        `thread ${thread.threadId} in schema ${schema}`,
        ...servers.map(
          s =>
            `${s.label} (pid ${s.proc.pid}, exit ${s.proc.exitCode ?? s.proc.signalCode ?? 'none'}): ` +
            `${s.all('admission-refused').length} admission refusals, ${s.all('thread-lease').length} thread lease calls`,
        ),
        ...servers
          .flatMap(s => s.events.filter(event => !quiet.has(event.type)).map(event => ({ ...event, server: s.label })))
          .sort((a, b) => a.at - b.at)
          .map(({ type, at, server, ...rest }) =>
            `+${at - start}ms ${server} ${type} ${JSON.stringify(rest)}`.slice(0, 400),
          ),
        ...servers.filter(s => s.stderr.trim()).map(s => `${s.label} stderr, last lines:\n${s.stderr.slice(-1500)}`),
      ].join('\n');
    },
    async cleanup() {
      const killed = await Promise.allSettled(servers.map(s => s.kill()));
      await store.db.none(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => {});
      await store.close();
      await dir.cleanup();
      const stuck = killed.find(result => result.status === 'rejected');
      if (stuck) throw stuck.reason;
    },
  };
}

/** No model call opened while another was open. */
export function oneAtATime(d: Deployment) {
  const opens = d.events('model-open');
  const closes = d.events('model-close');
  for (let i = 1; i < opens.length; i++) expect(opens[i]!.at).toBeGreaterThanOrEqual(closes[i - 1]!.at);
}

/** Two turns' model calls overlap when either opened before the other closed. */
export function overlap(
  a: { open: ServerEvent[]; close: ServerEvent[] },
  b: { open: ServerEvent[]; close: ServerEvent[] },
) {
  return a.open.some((open, i) =>
    b.open.some((other, j) => open.at < (b.close[j]?.at ?? Infinity) && other.at < (a.close[i]?.at ?? Infinity)),
  );
}
