/**
 * One conversation, several servers (COR-1713). Each server is its own OS process running
 * `test-fixtures/thread-admission.entry.ts`; they share Postgres and Redis, as replicas of one deployment do. A thread
 * runs one turn at a time across all of them: a turn that arrives while another holds the thread waits for it and
 * then reads its history, an approval and a direct turn never run side by side, a message or an abort sent from a
 * server that never saw the run reaches it, and a dead server's turn does not keep the thread: once nothing can
 * resume it, the next turn runs, and where recovery is on, the next turn recovers it first.
 *
 * A turn's model call is held open through files in a shared directory (`hold-<who>` / `release-<who>`), so every
 * ordering below is forced rather than timed. "Waiting" is observed as the store refusing the thread to that turn;
 * the assertions are on what users see: replies, what each model call was shown, and what was stored.
 *
 * Every agent here is a native durable agent on stores that admit runs, so none of its runs may touch the thread lease
 * in PubSub; each case also checks that no server made a thread lease call. The one case whose agent is not admitted
 * (NOT_ADMITTED) says so.
 *
 * Requires Postgres at POSTGRES_CONNECTION_STRING and Redis at REDIS_URL (`docker compose up`). Servers load
 * `@mastra/*` from source through the Vitest config's NODE_OPTIONS hook, or from `dist` with MASTRA_TEST_DIST=1. A
 * server is `node --import tsx <entry>` with no wrapper process, so
 * `child.kill()` ends it on Linux and Windows alike, and it exits by itself when the test process goes away.
 */
import { spawn } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { PostgresStore } from '@mastra/pg';
import { afterEach, describe, expect, it } from 'vitest';
import { getFreePort, makeStorageDir, PACKAGE_DIR, REDIS_URL, waitForServerHttp } from '../test-fixtures/harness';

const ENTRY = resolve(PACKAGE_DIR, 'test-fixtures/thread-admission.entry.ts');
const POSTGRES = process.env.POSTGRES_CONNECTION_STRING ?? 'postgres://postgres:postgres@localhost:5436/postgres';
const ENGINES = ['default-off', 'default-auto', 'evented'] as const;
type Engine = (typeof ENGINES)[number];
/** What the agents' `memory` is, as the environment of every server of a deployment. */
const MEMORY: Record<string, Record<string, string>> = { 'an instance': {}, 'a function': { FUNCTION_MEMORY: '1' } };
type ServerEvent = { type: string; at: number; [key: string]: any };

async function until<T>(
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

class Server {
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

  /** The next event of `type` from now on. */
  next(type: string, timeoutMs = 60_000): Promise<ServerEvent> {
    const seen = this.all(type).length;
    return until(
      () => {
        if (this.exited) throw new Error(`${this.label} exited before "${type}": ${this.stderr.slice(-2000)}`);
        return this.all(type)[seen];
      },
      `${this.label} "${type}"`,
      timeoutMs,
    );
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
}

/** A thread in a fresh schema and Redis prefix, and the servers that share it. */
async function deployment(engine: Engine, env: Record<string, string> = {}) {
  const id = randomUUID().replace(/-/g, '').slice(0, 12);
  const dir = await makeStorageDir('mastra-thread-admission-');
  const schema = `ta_${id}`;
  const thread = { resourceId: `customer-${id}`, threadId: `thread-${id}` };
  const store = new PostgresStore({ id: `ta-${id}`, connectionString: POSTGRES, schemaName: schema });
  await store.init();
  const now = new Date();
  await (await store.getStore('memory'))!.saveThread({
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
    hold: (who: string) => writeFileSync(join(dir.dir, `hold-${who}`), ''),
    release: (who: string) => writeFileSync(join(dir.dir, `release-${who}`), ''),
    opened: (who: string) => until(() => events('model-open', who)[0], `a "${who}" model call`),
    closed: (who: string) => until(() => events('model-close', who)[0], `the "${who}" model call to end`),
    /**
     * Whichever came first for turn `who`: the store refused the thread, or its model call opened. Refusals are read
     * from every server because on evented any server's workers may run the turn's steps; only one turn is ever
     * waiting in these cases.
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
      const { messages } = await (await store.getStore('memory'))!.listMessages({
        threadId: thread.threadId,
        perPage: false,
      });
      return messages.map(message => `${message.role}:${JSON.stringify(message.content)}`);
    },
    /** Signals stored for the thread that no run has taken yet. */
    async pendingSignals() {
      return (await store.getStore('memory'))!.listPendingSignals({ threadId: thread.threadId });
    },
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

/** Two turns' model calls overlap when either opened before the other closed. */
function overlap(a: { open: ServerEvent[]; close: ServerEvent[] }, b: { open: ServerEvent[]; close: ServerEvent[] }) {
  return a.open.some((open, i) =>
    b.open.some((other, j) => open.at < (b.close[j]?.at ?? Infinity) && other.at < (a.close[i]?.at ?? Infinity)),
  );
}

describe('a thread runs one turn at a time across servers', () => {
  let current: Awaited<ReturnType<typeof deployment>> | undefined;
  const start = async (engine: Engine, env?: Record<string, string>) => (current = await deployment(engine, env));
  afterEach(async ({ task }) => {
    const d = current;
    current = undefined;
    if (!d) return;
    if (task.result?.state === 'fail') console.error(`${task.name}\n${d.diagnostics()}`);
    const threadLeaseCalls = d.events('thread-lease');
    await d.cleanup();
    if (!d.takesThreadLease) expect(threadLeaseCalls).toEqual([]);
  });

  describe.each(ENGINES)('%s', engine => {
    // #30069: two servers start a turn on one thread at once; the second must answer from the first's history.
    it('a turn started while another server runs one waits for it and reads its history', async () => {
      const d = await start(engine);
      const [a, b] = await Promise.all([d.server('a'), d.server('b')]);
      d.hold('first');
      a.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      b.send({ cmd: 'stream', text: 'ask: what is my name?' });

      expect(await d.waitedOrWent('second')).toBe('waited');
      d.release('first');
      const [first, second] = await Promise.all([a.next('done'), b.next('done')]);

      expect(first).toMatchObject({ reply: 'noted' });
      expect(second).toMatchObject({ reply: 'name-known:true' });
      expect(second.error).toBeUndefined();
      const firstClose = (await d.closed('first')).at;
      expect(d.events('model-open', 'second').map(call => call.at > firstClose)).toEqual([true]);
    }, 180_000);

    // Two turns on other servers wait for the first; when it ends one of them takes the thread, and the other waits
    // for that one in turn instead of failing.
    it('three turns started on three servers run one after another, each reading the one before it', async () => {
      const d = await start(engine);
      const [a, b, c] = await Promise.all([d.server('a'), d.server('b'), d.server('c')]);
      d.hold('first');
      d.hold('second');
      d.hold('Q');
      a.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      b.send({ cmd: 'stream', text: 'ask: what is my name?' });
      c.send({ cmd: 'stream', text: 'queued: and now?' });
      const refusedRuns = () => new Set(d.events('admission-refused').map(event => event.runId)).size;
      await until(() => refusedRuns() >= 2, 'both later turns to wait for the first');

      const refusedBeforeEnd = d.events('admission-refused').length;
      d.release('first');
      // The turn that lost to the other one is refused again, this time by the winner, which is still running.
      await until(() => d.events('model-open', 'second')[0] ?? d.events('model-open', 'Q')[0], 'a later turn to run');
      await until(() => d.events('admission-refused').length > refusedBeforeEnd, 'the other turn to find the winner');
      d.release('second');
      d.release('Q');
      // A turn refused at once reports its end before this reads it.
      const doneOf = (server: Server) => until(() => server.all('done')[0], `${server.label} "done"`, 120_000);
      const [first, second, third] = await Promise.all([doneOf(a), doneOf(b), doneOf(c)]);

      expect([first.error, second.error, third.error]).toEqual([undefined, undefined, undefined]);
      expect(first).toMatchObject({ reply: 'noted' });
      expect(second).toMatchObject({ reply: 'name-known:true' });
      expect(third).toMatchObject({ reply: 'queued answered' });
      // One model call per turn, never two at once, each shown every reply saved before it.
      const calls = d.events('model-open');
      expect(calls.map(call => call.who).sort()).toEqual(['Q', 'first', 'second']);
      const closes = d.events('model-close');
      for (let i = 1; i < calls.length; i++) {
        expect(calls[i]!.at).toBeGreaterThan(closes.find(close => close.who === calls[i - 1]!.who)!.at);
      }
      const replyOf = { first: 'noted', second: 'name-known:true', Q: 'queued answered' } as Record<string, string>;
      expect(calls[1]!.replies).toEqual([replyOf[calls[0]!.who]]);
      expect(calls[2]!.replies).toEqual([replyOf[calls[0]!.who], replyOf[calls[1]!.who]]);
      // Each message was stored once.
      const users = (await d.storedTexts()).filter(text => text.startsWith('user:'));
      for (const text of ['name: my name is Arthur', 'ask: what is my name?', 'queued: and now?']) {
        expect(users.filter(stored => stored.includes(text))).toHaveLength(1);
      }
      expect(await d.pendingSignals()).toEqual([]);
    }, 240_000);

    // A direct turn started from a server that never saw the parked run runs; the approval stays answerable behind it.
    it.each([['a direct turn', { cmd: 'stream', text: 'direct: hello' }]])(
      'an approval given while %s runs waits for it, then runs once',
      async (_, startTurn) => {
        const d = await start(engine);
        const owner = await d.server('owner');
        owner.send({ cmd: 'park', text: 'pay: the invoice' });
        const { runId } = await owner.next('parked');
        // Started after the run parked, so it never saw the run.
        const other = await d.server('other');
        d.hold('B');
        other.send(startTurn);
        await d.opened('B');
        owner.send({ cmd: 'approve', runId });

        expect(await d.waitedOrWent('A-resumed')).toBe('waited');
        d.release('B');
        const [direct, approved] = await Promise.all([other.next('done'), owner.next('approved')]);

        expect(direct).toMatchObject({ reply: 'B aPaid=false' });
        expect(direct.runId).not.toBe(runId);
        expect(await d.pendingSignals()).toEqual([]);
        expect(approved).toMatchObject({ reply: 'A paid' });
        expect(d.events('pay-executed')).toHaveLength(1);
        expect(
          overlap(
            { open: d.events('model-open', 'A-resumed'), close: d.events('model-close', 'A-resumed') },
            { open: d.events('model-open', 'B'), close: d.events('model-close', 'B') },
          ),
        ).toBe(false);
      },
      180_000,
    );

    it('a message queued behind an approval on its server runs once after a direct turn from another server ends, and the approval still runs', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      owner.send({ cmd: 'queue', text: 'queued: and then?' });
      expect((await owner.next('queued')).error).toBeUndefined();
      const other = await d.server('other');
      other.send({ cmd: 'stream', text: 'direct: hello' });
      expect(await other.next('done')).toMatchObject({ reply: 'B aPaid=false' });

      await until(
        async () => (await d.storedTexts()).some(text => text.includes('queued answered')),
        'the queued reply',
      );
      const queued = d.events('model-open', 'Q');
      expect(queued).toHaveLength(1);
      expect(queued[0]!.replies).toContain('B aPaid=false');
      owner.send({ cmd: 'approve', runId });
      expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
      expect(d.events('pay-executed')).toHaveLength(1);
      expect((await d.storedTexts()).filter(text => text.includes('queued: and then?'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // A message woken from a server that never saw the parked run is stored for that run, as on the thread lease, and
    // starts no turn; the approval given from another server takes it.
    it('a message woken from a server that never saw a parked approval is delivered to it, and the approval takes it once and runs once', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      // Started after the run parked, so it never saw the run.
      const other = await d.server('other');
      other.send({ cmd: 'signal', idle: 'wake', text: 'direct: SIGNAL_T hello' });
      expect(await other.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      const approvedAt = Date.now();
      owner.send({ cmd: 'approve', runId });
      expect((await owner.next('approved')).error).toBeUndefined();

      expect(d.events('pay-executed')).toHaveLength(1);
      // No turn ran for the message: the only model call before the approval is the parked turn's own.
      const calls = d.events('model-open');
      expect(calls.filter(call => call.at < approvedAt).map(call => call.who)).toEqual(['A-ask']);
      const signalled = calls.filter(call => call.signal);
      expect(signalled.length).toBeGreaterThan(0);
      expect(signalled.every(call => call.at > approvedAt)).toBe(true);
      expect(other.all('done')).toEqual([]);
      expect((await d.storedTexts()).filter(text => text.includes('SIGNAL_T'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // The first server parked the turn and is gone, as after a deploy. The message waits for the decision, which another
    // server takes.
    it.each([
      ['sent', 'approves'],
      ['sent', 'declines'],
      ['queued', 'approves'],
      ['queued', 'declines'],
    ])(
      'a message %s from another server behind an approval whose server shut down waits, and is answered once after that server %s it',
      async (how, decides) => {
        const d = await start(engine);
        const owner = await d.server('owner');
        owner.send({ cmd: 'park', text: 'pay: the invoice' });
        const { runId } = await owner.next('parked');
        owner.send({ cmd: 'shutdown' });
        await until(() => owner.exited, 'the first server to shut down');
        const other = await d.server('other');
        other.send({ cmd: how === 'sent' ? 'signal' : 'queue', text: 'direct: SIGNAL_T hello' });
        expect(await other.next(how === 'sent' ? 'signal' : 'queued')).toMatchObject({
          accepted: { action: 'deliver', runId },
        });
        expect(await d.pendingSignals()).toHaveLength(1);
        expect(d.events('model-open').map(call => call.who)).toEqual(['A-ask']);

        other.send({ cmd: 'approve', runId, decline: decides === 'declines' });
        expect((await other.next('approved')).error).toBeUndefined();
        await until(async () => (await d.storedTexts()).some(text => text.includes('B aPaid=')), 'the answer');
        expect(d.events('pay-executed')).toHaveLength(decides === 'approves' ? 1 : 0);
        // By the end of a later turn, a second answer would have been asked for too.
        other.send({ cmd: 'stream', text: 'ask: what is my name?' });
        expect((await other.next('done')).error).toBeUndefined();
        expect(d.events('model-open', 'B')).toHaveLength(1);
        const stored = await d.storedTexts();
        expect(stored.filter(text => text.includes('SIGNAL_T'))).toHaveLength(1);
        expect(stored.filter(text => text.includes('B aPaid='))).toHaveLength(1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    it('a direct turn started while an approved call runs waits for it and sees its result', async () => {
      const d = await start(engine);
      const [owner, other] = await Promise.all([d.server('owner'), d.server('other')]);
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      d.hold('A-resumed');
      owner.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
      other.send({ cmd: 'stream', text: 'direct: hello' });

      expect(await d.waitedOrWent('B')).toBe('waited');
      d.release('A-resumed');
      const [approved, direct] = await Promise.all([owner.next('approved'), other.next('done')]);

      expect(approved).toMatchObject({ reply: 'A paid' });
      expect(direct).toMatchObject({ reply: 'B aPaid=true' });
      expect(d.events('pay-executed')).toHaveLength(1);
    }, 180_000);
  });

  describe.each(['default-off', 'evented'] as const)('%s', engine => {
    // A user stops a reply from a replica that never ran or watched the thread, through the abort route.
    it('a server that never saw the turn stops it for its own resource only, and the next turn runs', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const ownerDone = owner.next('done');
      await d.opened('first');
      // Started only now, so no step of the turn can have run in it.
      const port = await getFreePort();
      const cold = await d.server('cold', { PORT: String(port) });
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
      const wrong = { resourceId: `not-${d.thread.resourceId}`, threadId: d.thread.threadId };

      // The route refuses another resource's thread before the agent runs; the agent method it calls, given the
      // same target, finds no run of that resource.
      expect((await abortRoute(wrong)).status).toBe(403);
      cold.send({ cmd: 'abort', ...wrong });
      expect(await cold.next('abort')).toMatchObject({ aborted: false });
      expect(d.events('model-close', 'first')).toEqual([]);

      expect(await abortRoute(d.thread)).toEqual({ status: 200, body: { aborted: true } });
      expect(await d.closed('first')).toMatchObject({ aborted: true });
      expect((await ownerDone).reply).toBe('');

      cold.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const next = await cold.next('done');
      expect(next.error).toBeUndefined();
      expect(next.reply).toMatch(/^name-known:/);
    }, 180_000);
  });

  describe.each(['default-off', 'default-auto'] as const)('%s', engine => {
    // A signal sent from a server that never saw the run is stored for the run the store names, which takes it while
    // it runs, so nothing is left stored once the turn ends.
    const signalReachesRunningTurn = async (coldEnv: Record<string, string> = {}) => {
      const d = await start(engine);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      const cold = await d.server('cold', coldEnv);
      cold.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      d.release('first');

      const done = await owner.next('done');
      expect(done.error).toBeUndefined();
      expect(done.runId).toBe(runId);
      expect(d.events('model-open', 'first').some(call => call.signal)).toBe(true);
      // The cold server started no turn of its own, so none of its turns was refused the thread.
      expect(cold.all('model-open')).toEqual([]);
      expect(cold.all('admission-refused')).toEqual([]);
      expect(await d.pendingSignals()).toEqual([]);
    };

    it(
      'a signal from a server that never saw the run reaches the running turn, and is not left stored',
      () => signalReachesRunningTurn(),
      180_000,
    );

    // Which run holds the thread decides whether the signal joins that run or starts one. A store that answers after
    // a lease renewal (a third of the lease TTL) still has the last word: read as an idle thread, the signal would
    // start a turn that waits for the running one instead of joining it.
    it(
      'a signal from a server that reads the thread holder slowly still reaches the running turn',
      () => signalReachesRunningTurn({ MASTRA_AGENT_THREAD_LEASE_TTL_MS: '3000', HOLDER_READ_DELAY_MS: '1500' }),
      180_000,
    );
  });

  describe('evented', () => {
    // The turn's steps run on a server that did not start it, so its tool starts the inner turn there. (A tool that
    // starts a turn on its own thread in the process that started the holder waits in that process's thread runtime
    // before admission, as it does without admission.)
    it.each(['awaited', 'timer', 'detached'])(
      'a turn a tool of the holder starts on its thread (%s) is refused at once as nested',
      async how => {
        const d = await start('evented');
        const reader = await d.server('reader', { NO_WORKERS: '1' });
        const worker = await d.server('worker', { NEST_START: how });
        reader.send({ cmd: 'stream', text: 'nest: start a turn from the tool' });
        const nested = await worker.next('nested', 60_000);
        expect(nested).toMatchObject({ name: 'AgentThreadLeaseConflictError' });
        expect(nested.ms).toBeLessThan(2_000);
        expect(await reader.next('done', 60_000)).toMatchObject({ reply: 'nest done' });
        expect(d.events('model-open', 'inner')).toEqual([]);
      },
      180_000,
    );
  });

  describe('evented', () => {
    // A message sent from a server that never saw the run reaches it. A transient signal the parked run took does
    // not reach the direct turn that ran meanwhile.
    it('a signal from a server that never saw the run reaches the resumed approval, and nothing else', async () => {
      const d = await start('evented');
      const [owner, other] = await Promise.all([d.server('owner'), d.server('other')]);
      // The transient signal arrives while the run's first model call is open, so the run takes it before it parks.
      d.hold('A-first');
      owner.send({ cmd: 'park', text: 'pay:signal the invoice' });
      await d.opened('A-first');
      owner.send({ cmd: 'transient', text: 'TRANSIENT_S' });
      expect(await owner.next('transient')).toMatchObject({ accepted: { action: 'deliver' } });
      d.release('A-first');
      const { runId } = await owner.next('parked');
      other.send({ cmd: 'stream', text: 'direct: hello' });
      expect(await other.next('done')).toMatchObject({ reply: 'B aPaid=false' });

      d.hold('A-resumed');
      owner.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
      const cold = await d.server('cold');
      cold.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver' } });
      // The sender is answered once the signal is published, before the run's server stores it and cuts the held call
      // short to take it. Released earlier, the call would finish and the signal would take a step of its own.
      await until(
        () =>
          d.events('model-close', 'A-resumed').some(call => call.aborted) ||
          d.events('model-open', 'A-resumed').some(call => call.signal),
        'the resumed run to take the signal',
      );
      d.release('A-resumed');
      expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });

      expect(d.events('model-open', 'B').map(call => call.transient)).toEqual([false]);
      expect(d.events('model-open', 'A-resumed').some(call => call.signal)).toBe(true);
      expect(d.events('model-open').filter(call => call.signal && call.who !== 'A-resumed')).toEqual([]);
    }, 180_000);
  });

  describe.each(ENGINES)('%s', engine => {
    // A follow-up queued from another server is taken by the next turn. Cancelling it once that turn took it cancels
    // nothing, and it is answered exactly once.
    it('cancelling a queued follow-up after its turn took it cancels nothing, and it is answered once', async () => {
      const d = await start(engine);
      const [owner, cold] = await Promise.all([d.server('owner'), d.server('cold')]);
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      cold.send({ cmd: 'queue', text: 'queued: and then?' });
      const queued = await cold.next('queued');
      expect(queued.error).toBeUndefined();

      d.hold('Q');
      d.release('first');
      await d.opened('Q');
      cold.send({ cmd: 'cancel', ids: [queued.id] });
      expect(await cold.next('cancelled')).toMatchObject({ ids: [] });
      d.release('Q');

      // A later turn on the thread runs after the follow-up's turn, so by then a second answer would be stored too.
      await until(
        async () => (await d.storedTexts()).some(text => text.includes('queued answered')),
        'the follow-up reply',
      );
      cold.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect((await cold.next('done')).error).toBeUndefined();
      const stored = await d.storedTexts();
      // A queued message is stored as a `signal` message, not a `user` one.
      expect(stored.filter(text => text.includes('queued: and then?'))).toHaveLength(1);
      expect(stored.filter(text => text.includes('queued answered'))).toHaveLength(1);
      expect(d.events('model-open', 'Q')).toHaveLength(1);
    }, 180_000);

    // The follow-up is queued on the server that started the turn, which keeps it there for after the turn. On evented
    // that server runs no steps: another server's workers run the turn.
    it('a message queued for after a turn on the server that started it runs once after it, reading its reply', async () => {
      const d = await start(engine);
      const starter = await d.server('starter', engine === 'evented' ? { NO_WORKERS: '1' } : {});
      if (engine === 'evented') await d.server('worker');
      d.hold('first');
      starter.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      starter.send({ cmd: 'queue', text: 'queued: and then?' });
      expect((await starter.next('queued')).error).toBeUndefined();

      const done = starter.next('done');
      d.release('first');
      expect(await done).toMatchObject({ reply: 'noted' });
      await d.closed('Q');
      await until(
        async () => (await d.storedTexts()).some(text => text.includes('queued answered')),
        'the follow-up reply',
      );
      expect(d.events('model-open', 'Q').map(call => call.replies)).toEqual([['noted']]);
      const stored = await d.storedTexts();
      expect(stored.filter(text => text.includes('queued: and then?'))).toHaveLength(1);
      expect(stored.filter(text => text.includes('queued answered'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    it('a message the server that started a turn sends to it reaches that turn once, wherever its steps run', async () => {
      const d = await start(engine);
      const starter = await d.server('starter', engine === 'evented' ? { NO_WORKERS: '1' } : {});
      if (engine === 'evented') await d.server('worker');
      d.hold('first');
      starter.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await starter.next('started');
      await d.opened('first');
      starter.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await starter.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });

      const done = starter.next('done');
      d.release('first');
      const ended = await done;
      expect(ended.runId).toBe(runId);
      expect(ended.error).toBeUndefined();
      expect(d.events('model-open', 'first').some(call => call.signal)).toBe(true);
      expect(d.events('model-open').filter(call => call.who !== 'first')).toEqual([]);
      expect((await d.storedTexts()).filter(text => text.includes('SIGNAL_T'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });

  describe.each(ENGINES)('%s', engine => {
    /** A turn whose model call is held open on `owner`, and `cold`, started after it, which runs no steps itself. */
    const turnRunningElsewhere = async (coldEnv: Record<string, string> = {}, env?: Record<string, string>) => {
      const d = await start(engine, env);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      const cold = await d.server('cold', { NO_WORKERS: '1', ...coldEnv });
      return { d, owner, cold, runId: runId as string };
    };
    const storedWith = async (d: Awaited<ReturnType<typeof deployment>>, text: string) =>
      (await d.storedTexts()).filter(stored => stored.includes(text)).length;

    it.each(['wake', 'persist'])(
      'a message sent with ifIdle %s from a server that never saw the running turn reaches it with its ifActive attributes',
      async idle => {
        const { d, owner, cold, runId } = await turnRunningElsewhere();
        cold.send({ cmd: 'signal', idle, tagged: true, text: 'SIGNAL_T: also add a note' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
        const done = owner.next('done');
        d.release('first');
        expect(await done).toMatchObject({ runId });

        const { messages } = await (await d.store.getStore('memory'))!.listMessages({
          threadId: d.thread.threadId,
          perPage: false,
        });
        const saved = messages.map(message => JSON.stringify(message)).filter(text => text.includes('SIGNAL_T'));
        expect(saved).toHaveLength(1);
        expect(saved[0]).toContain('while-running');
        expect(saved[0]).not.toContain('while-idle');
      },
      180_000,
    );

    // #31495: what to do with a message on an idle thread was decided from what the sending server had seen.
    it.each([
      ['persist', 'SIGNAL_T', 'an instance', false],
      ['discard', 'SIGNAL_T', 'an instance', false],
      ['persist', 'TRANSIENT_S', 'an instance', true],
      ['persist', 'SIGNAL_T', 'a function', false],
    ])(
      'a message sent with ifIdle %s (%s, memory is %s) from a server that never saw the running turn reaches that turn once',
      async (idle, text, memory, transient) => {
        const { d, owner, cold, runId } = await turnRunningElsewhere({}, MEMORY[memory]);
        cold.send({ cmd: 'signal', active: 'deliver', idle, text: `${text}: also add a note`, transient });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
        const done = owner.next('done');
        d.release('first');

        expect(await done).toMatchObject({ runId });
        expect(d.events('model-open').filter(call => (transient ? call.transient : call.signal))).toHaveLength(1);
        expect(await storedWith(d, text)).toBe(transient ? 0 : 1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    it('a message sent with ifIdle persist from a server that never saw a parked approval is taken once by the approval', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      const cold = await d.server('cold');
      cold.send({ cmd: 'signal', idle: 'persist', text: 'SIGNAL_T: also add a note' });
      expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      owner.send({ cmd: 'approve', runId });

      expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
      expect(d.events('model-open').filter(call => call.signal)).toHaveLength(1);
      expect(await storedWith(d, 'SIGNAL_T')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    it.each([
      ['discard', 'persist'],
      ['wake', 'wake'],
    ])(
      'a message for a turn running on another server follows its ifActive behavior when that is not deliver (ifIdle %s, %s)',
      async (keptIdle, droppedIdle) => {
        const { d, owner, cold } = await turnRunningElsewhere();
        cold.send({ cmd: 'signal', active: 'persist', idle: keptIdle, text: 'SIGNAL_T kept' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'persist' } });
        expect(await storedWith(d, 'SIGNAL_T kept')).toBe(1);
        cold.send({ cmd: 'signal', active: 'discard', idle: droppedIdle, text: 'SIGNAL_T dropped' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'discard' } });
        const done = owner.next('done');
        d.release('first');

        expect(await done).toMatchObject({ reply: 'noted' });
        expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
        expect(await storedWith(d, 'SIGNAL_T kept')).toBe(1);
        expect(await storedWith(d, 'SIGNAL_T dropped')).toBe(0);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    // The turn answers `persist` for a message pinned to it, and the sending server has to save it.
    it.each(['persist', 'discard'])(
      'a message meant for the running turn, to be saved while it runs, is saved from a server that never saw it (ifIdle %s)',
      async idle => {
        const { d, owner, cold, runId } = await turnRunningElsewhere();
        cold.send({ cmd: 'signal', active: 'persist', idle, pin: runId, text: 'SIGNAL_T kept' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'persist' } });
        expect(await storedWith(d, 'SIGNAL_T kept')).toBe(1);
        const done = owner.next('done');
        d.release('first');

        expect(await done).toMatchObject({ reply: 'noted' });
        expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
        expect(await storedWith(d, 'SIGNAL_T kept')).toBe(1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    // The rule of #34045, on a server that never saw the thread.
    it.each(['wake', 'persist', 'discard'])(
      'a message meant for one run, sent with ifIdle %s from a server that never saw the thread, never lands in another run',
      async idle => {
        const { d, owner, cold, runId } = await turnRunningElsewhere();
        cold.send({ cmd: 'signal', idle, pin: 'an-earlier-run', text: 'SIGNAL_T for the earlier run' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'discard' } });
        cold.send({ cmd: 'signal', idle, pin: runId, text: 'SIGNAL_T for this run' });
        expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
        const done = owner.next('done');
        d.release('first');

        expect(await done).toMatchObject({ runId });
        expect(d.events('model-open').filter(call => call.signal)).toHaveLength(1);
        expect(await storedWith(d, 'for the earlier run')).toBe(0);
        expect(await storedWith(d, 'for this run')).toBe(1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    // The second message joins the first one's wake, which is still reading the thread's run.
    it.each([
      ['second', undefined, 'an-earlier-run'],
      ['first', 'an-earlier-run', undefined],
    ])(
      'of two messages sent together from a server that never saw the thread, the %s one, meant for another run, is dropped and the other delivered',
      async (_, firstPin, secondPin) => {
        const { d, owner, cold, runId } = await turnRunningElsewhere({ HOLDER_READ_DELAY_MS: '1500' });
        const textOf = (pin?: string) => (pin ? 'SIGNAL_T for the earlier run' : 'SIGNAL_T for the thread');
        cold.send({ cmd: 'signal', pin: firstPin, text: textOf(firstPin) });
        cold.send({ cmd: 'signal', pin: secondPin, text: textOf(secondPin) });
        await until(() => cold.all('signal').length === 2, 'both messages to be answered');
        const answerTo = (pin?: string) => cold.all('signal').find(event => event.text === textOf(pin));
        expect(answerTo('an-earlier-run')).toMatchObject({ accepted: { action: 'discard' } });
        expect(answerTo()).toMatchObject({ accepted: { action: 'deliver', runId } });
        const done = owner.next('done');
        d.release('first');

        expect(await done).toMatchObject({ runId });
        expect(d.events('model-open').filter(call => call.signal)).toHaveLength(1);
        expect(await storedWith(d, 'for the earlier run')).toBe(0);
        expect(await storedWith(d, 'for the thread')).toBe(1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    it("a message for another agent sent with ifIdle persist during this agent's turn is saved and not shown to that turn", async () => {
      const { d, owner } = await turnRunningElsewhere();
      owner.send({ cmd: 'signal', billing: true, idle: 'persist', text: 'SIGNAL_T: for billing' });
      expect(await owner.next('signal')).toMatchObject({ accepted: { action: 'persist' } });
      const done = owner.next('done');
      d.release('first');

      expect(await done).toMatchObject({ reply: 'noted' });
      expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
      expect(await storedWith(d, 'SIGNAL_T')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // Nothing takes the message as part of a turn, so it must be in the thread for the next one.
    it.each([
      ['the turn ends while the message is stored for it', { HOLD_SIGNAL_INSERT: '1' }],
      ["the thread's run can't be read", { FAIL_HOLDER_READ: '1' }],
    ])(
      'a message sent with ifIdle persist is saved once when %s',
      async (_, coldEnv: Record<string, string>) => {
        const { d, owner, cold } = await turnRunningElsewhere(coldEnv);
        const memory = (await d.store.getStore('memory'))!;
        const sent = cold.next('signal');
        cold.send({ cmd: 'signal', idle: 'persist', text: 'SIGNAL_T: also add a note' });
        if (coldEnv.HOLD_SIGNAL_INSERT) await until(() => cold.all('signal-insert-held')[0], 'the insert to be held');
        else await sent;
        const done = owner.next('done');
        d.release('first');
        await done;
        await until(
          async () => (await memory.getSignalRun({ threadId: d.thread.threadId })) === null,
          'the turn to give up the thread',
        );
        d.release('insert');

        expect(await sent).toMatchObject({ accepted: { action: 'persist' } });
        expect(await d.pendingSignals()).toEqual([]);
        expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
        owner.send({ cmd: 'stream', text: 'ask: what is my name?' });
        expect(await owner.next('done')).toMatchObject({ reply: 'name-known:true' });
        expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([true]);
        expect(await storedWith(d, 'SIGNAL_T')).toBe(1);
      },
      180_000,
    );
  });

  describe.each(ENGINES)('%s', engine => {
    // A turn takes a message and then fails, and the broker refuses its outcome. On evented that leaves its run named as
    // the thread's run with nothing left to clear it: the processor gives up on the run's terminal delivery after the
    // failure was saved, before its close, and the next turn settles that run from what it committed. The default
    // engines close the run in the process that ran it, so their next turn finds the thread free. On every engine the
    // next turn runs and is not handed the message the failed turn took. On the default engines a boot's recovery
    // afterwards does not run the failed turn again behind it.
    it('a turn that took a message and failed does not keep the thread or replay the message (evented: with its outcome abandoned)', async () => {
      const d = await start(engine);
      const owner = await d.server('owner', { FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await owner.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      d.release('first');
      await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');
      if (engine === 'evented') {
        await until(
          () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
          "the broker to refuse the failed turn's outcome",
        );
      }
      const memory = (await d.store.getStore('memory'))!;
      const workflows = (await d.store.getStore('workflows'))!;
      await until(
        async () => !(await workflows.getRunOwnership({ runId }))?.live,
        'the failed turn to give up its claim',
      );
      if (engine === 'evented') {
        // Nothing is left to clear it: the thread still names the failed turn's run, whose saved loop shows the
        // failed step but never its end.
        expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBe(runId);
        const snapshot = await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId });
        expect(snapshot?.status).toBe('running');
        expect((snapshot?.context as Record<string, { status?: string }>)['map-final-output']?.status).toBe('failed');
      }

      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await next.next('done', 90_000);
      expect(done.error).toBeUndefined();
      expect(done.reply).toMatch(/^name-known:/);
      // The failed turn took the message and dropped it with its reply; handed back, the next turn would take it as new
      // input and show it to the model.
      expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
      expect(done.types).not.toContain('data-user-message');
      expect(await d.pendingSignals()).toEqual([]);
      if (engine === 'evented') return;

      // A boot with automatic recovery, after the next turn ended: the failed turn's run must stay ended.
      const calls = d.events('model-open').length;
      const storedBefore = await d.storedTexts();
      const boot = await d.server('boot');
      boot.send({ cmd: 'recover-active' });
      const recovered = await boot.next('recovered-active', 90_000);
      await until(
        async () => !(await workflows.getRunOwnership({ runId }))?.live,
        'any recovery of the failed turn to end',
      );
      // Restarted, the failed turn would save its reply after the next turn's.
      expect(await d.storedTexts()).toEqual(storedBefore);
      expect(recovered.runs).toEqual([]);
      expect(d.events('model-open').slice(calls)).toEqual([]);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).not.toBe(runId);

      // Recovering the failed turn by its id ends with an error and runs nothing: nothing of the run is left to
      // recover.
      boot.send({ cmd: 'recover', runId });
      const again = await boot.next('recovered', 90_000);
      expect(again.error).toBeDefined();
      expect(d.events('model-open').slice(calls)).toEqual([]);
      expect(await d.storedTexts()).toEqual(storedBefore);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // As above, but the turn fails inside the iteration that took the message, after that iteration's model call
    // committed it. The broker refuses only evented outcomes; the default engines end such a turn in its own process.
    it('a turn that fails inside the iteration that took a message does not replay that message (evented: with its outcome abandoned)', async () => {
      const d = await start(engine);
      const owner = await d.server('owner', { FAIL_LOOKUP_RESULT: '1', FAIL_ROOT_FINISH: '1' });
      d.hold('L');
      owner.send({ cmd: 'stream', text: 'look: the invoice' });
      const { runId } = await owner.next('started');
      await d.opened('L');
      owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await owner.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      d.release('L');
      const failed = await owner.next('done', 90_000);
      // On evented the refused outcome never reaches the caller's stream, which gives up on the run instead.
      expect(failed.error?.message).toMatch(engine === 'evented' ? /could not verify/ : /lookup result/);
      // The message's hint cut the held request short, and the request that took the message is the one that asked
      // for `lookup`: the iteration's own model step took it, not a drain after a finished first answer.
      expect(d.events('model-open', 'L').map(call => call.signal)).toEqual([false, true]);
      expect(d.events('model-close', 'L').map(call => call.aborted)).toEqual([true, false]);
      expect(failed.reply).not.toContain('looked');
      expect((await d.storedTexts()).some(text => text.includes('looked'))).toBe(false);
      const memory = (await d.store.getStore('memory'))!;
      const workflows = (await d.store.getStore('workflows'))!;
      await until(
        async () => !(await workflows.getRunOwnership({ runId }))?.live,
        'the failed turn to give up its claim',
      );
      if (engine === 'evented') {
        expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBe(runId);
        const loop = await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId });
        const iteration = (loop?.context as Record<string, any>)['durable-agentic-execution'];
        expect(loop?.status).toBe('running');
        expect(iteration?.status).toBe('failed');
        // The iteration ran under its own run id. Its failure carried its state to the loop, whose saved state lists
        // the message as taken; the iteration's own snapshot is gone.
        const nestedRunId = iteration?.metadata?.nestedRunId;
        expect(nestedRunId).toEqual(expect.any(String));
        expect(nestedRunId).not.toBe(runId);
        expect(
          await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-execution', runId: nestedRunId }),
        ).toBeNull();
        expect((loop?.value as { consumedSignalIds?: string[] })?.consumedSignalIds).toHaveLength(1);
      }

      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await next.next('done', 90_000);
      expect(done.error).toBeUndefined();
      expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
      expect(done.types).not.toContain('data-user-message');
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });

  describe('evented', () => {
    /** A turn that took a message and failed, with its outcome refused, so the thread still names its run. */
    const failedTurnLeftOnThread = async (d: Awaited<ReturnType<typeof deployment>>) => {
      const owner = await d.server('owner', { FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect((await owner.next('signal')).accepted?.action).toBe('deliver');
      d.release('first');
      await until(
        () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
        "the broker to refuse the failed turn's outcome",
      );
      const workflows = (await d.store.getStore('workflows'))!;
      await until(
        async () => !(await workflows.getRunOwnership({ runId }))?.live,
        'the failed turn to give up its claim',
      );
      return { owner, runId, workflows, memory: (await d.store.getStore('memory'))! };
    };

    // The turn retiring the failed one dies after it took over that run's claim and before the thread moved on. The
    // thread still names the failed run, whose saved state still lists the message it took, so the next turn retires
    // it as an ended run and is not handed that message.
    it('a turn that dies while it retires a failed turn leaves it for the next turn, which does not replay its message', async () => {
      const d = await start('evented');
      const { owner, runId, memory } = await failedTurnLeftOnThread(d);
      // Its workers would refuse the outcomes of the turns below too.
      await owner.kill();
      const dying = await d.server('dying', { EXIT_BEFORE_ADMIT_PAST: '1' });
      dying.send({ cmd: 'stream', text: 'ask: what is my name?' });
      await until(() => dying.exited, 'the retiring turn to die', 90_000);
      expect(dying.all('exiting-before-admit-past').map(event => event.holder)).toEqual([runId]);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBe(runId);

      // The dead turn's claim on the failed run is never released, so this waits for it to lapse.
      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await next.next('done', 150_000);
      expect(done.error).toBeUndefined();
      expect(done.reply).toMatch(/^name-known:/);
      expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
      expect(done.types).not.toContain('data-user-message');
      expect(await d.pendingSignals()).toEqual([]);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
    }, 240_000);

    // An agent whose store does not admit runs takes the thread lease and is not retired by anyone, so its turn with
    // an abandoned outcome stays the deployment's to recover, as it was before admission.
    it('a failed turn of an agent that is not admitted, with its outcome abandoned, is still recovered', async () => {
      const d = await start('evented');
      d.takesThreadLease = true;
      const owner = await d.server('owner', { NOT_ADMITTED: '1', FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await until(
        () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
        "the broker to refuse the failed turn's outcome",
      );
      await owner.kill();
      const workflows = (await d.store.getStore('workflows'))!;
      await until(
        async () => !(await workflows.getRunOwnership({ runId }))?.live,
        'the failed turn to give up its claim',
      );
      const snapshot = await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId });
      expect(snapshot?.status).toBe('running');
      expect((snapshot?.context as Record<string, { status?: string }>)['map-final-output']?.status).toBe('failed');

      const boot = await d.server('boot', { NOT_ADMITTED: '1' });
      boot.send({ cmd: 'recover-active' });
      const recovered = await boot.next('recovered-active', 90_000);
      expect(recovered.runs.map((run: { runId: string }) => run.runId)).toEqual([runId]);
      // The recovery saves the reply the failed turn could not, without calling the model again.
      await until(
        async () => (await d.storedTexts()).some(text => text.startsWith('assistant:') && text.includes('noted')),
        'the recovered reply to be saved',
      );
      expect(d.events('model-open', 'first')).toHaveLength(1);
    }, 180_000);
  });

  describe.each(ENGINES)('%s', engine => {
    // #30797: a message sent to a turn parked on an approval waits for that turn. Approved from another server after
    // the server it was sent to is gone, the turn continues there, and the message must go with it rather than die
    // with that server.
    it('a message sent while a turn waits for approval reaches that turn when another server approves it after the first one died', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await owner.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      await owner.kill();
      // The message is kept in storage for the parked turn, not only in the dead server or on the bus.
      expect(await d.pendingSignals()).toHaveLength(1);

      // Started only now, so it never saw the message go out.
      const other = await d.server('other');
      other.send({ cmd: 'approve', runId });
      expect(await other.next('approved')).toMatchObject({ reply: 'A paid' });

      expect(d.events('pay-executed')).toHaveLength(1);
      const resumed = d.events('model-open', 'A-resumed');
      expect(resumed.length).toBeGreaterThan(0);
      expect(resumed.every(call => call.server === 'other')).toBe(true);
      expect(resumed.some(call => call.signal)).toBe(true);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // #30797 from a server that started after the turn parked, so it never saw the run: the message is stored for the
    // parked turn, as on the thread lease, and starts no turn of its own. Approved from another server after the
    // server that parked it died, the turn takes the message once.
    it('a message from a server that never saw a turn waiting for approval is stored for that turn, which takes it once when approved', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      const cold = await d.server('cold');
      cold.send({ cmd: 'signal', text: 'direct: SIGNAL_T also add a note' });
      expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      await owner.kill();

      const other = await d.server('other');
      const approvedAt = Date.now();
      other.send({ cmd: 'approve', runId });
      expect((await other.next('approved')).error).toBeUndefined();

      expect(d.events('pay-executed')).toHaveLength(1);
      // No turn ran for the message: the only model call before the approval is the parked turn's own.
      const calls = d.events('model-open');
      expect(calls.filter(call => call.at < approvedAt).map(call => call.who)).toEqual(['A-ask']);
      const signalled = calls.filter(call => call.signal);
      expect(signalled.length).toBeGreaterThan(0);
      expect(signalled.every(call => call.at > approvedAt)).toBe(true);
      expect((await d.storedTexts()).filter(text => text.includes('SIGNAL_T'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });

  describe('default-off', () => {
    // Recovery is off, so nothing resumes a turn whose server died. A resumed approval stores its run as running
    // (#27619); that must not keep the thread once the dead server's claim on the run has lapsed.
    it('after a server dies during an approved call, the next turn runs and the approved tool does not run again', async () => {
      const d = await start('default-off');
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      d.hold('A-resumed');
      owner.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
      await owner.kill();

      // The dead server's claim is never renewed, so the turn waits for it to lapse (about 15 s) and then runs.
      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'direct: hello' });
      const done = await next.next('done', 90_000);

      expect(done.error).toBeUndefined();
      expect(done.reply).toMatch(/^B aPaid=/);
      expect(next.all('model-open').map(call => call.who)).toEqual(['B']);
      expect(d.events('pay-executed')).toHaveLength(1);
      expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
    }, 180_000);
  });

  describe('default-auto', () => {
    // Recovery is on, so a turn whose server died is the deployment's to recover, not to retire. Recovery runs at a
    // server's boot, and these servers neither run it nor reboot: the survivor was up before the turn started, so no
    // boot of its saw the turn. A new turn on the survivor must recover the dead turn itself, without forcing it,
    // once its claim lapses, wait for it, and answer from its reply, instead of being refused until some server boots.
    it('after a server dies mid-reply, a replica that was already up finishes that reply once, then answers the next turn from it', async () => {
      const d = await start('default-auto');
      const [owner, survivor] = await Promise.all([d.server('owner'), d.server('survivor')]);
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      await owner.kill();
      // The owner's call took the hold when it opened. The release keeps the recovered call from waiting on a hold.
      d.release('first');

      // The dead server's claim is never renewed, so the turn waits for it to lapse (about 15 s), for the recovered
      // turn to finish, and then runs.
      survivor.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await survivor.next('done', 120_000);

      expect(done.error).toBeUndefined();
      expect(done.runId).not.toBe(runId);
      expect(done.reply).toBe('name-known:true');
      // The dead turn's model call ran once more, on the survivor, to the end; the owner's never ended.
      expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'survivor']);
      const recovered = d.events('model-close', 'first');
      expect(recovered.map(call => [call.server, call.aborted])).toEqual([['survivor', false]]);
      // The next turn opened after the recovered reply and was shown it.
      const asked = d.events('model-open', 'second');
      expect(asked.map(call => call.noted)).toEqual([true]);
      expect(asked[0]!.at).toBeGreaterThan(recovered[0]!.at);

      const stored = await d.storedTexts();
      const names = stored.filter(text => text.startsWith('user:') && text.includes('name: my name is Arthur'));
      expect(names).toHaveLength(1);
      const replies = stored.filter(text => text.startsWith('assistant:') && text.includes('noted'));
      expect(replies).toHaveLength(1);
      const asks = stored.filter(text => text.startsWith('user:') && text.includes('ask: what is my name?'));
      expect(asks).toHaveLength(1);
      expect(stored.indexOf(replies[0]!)).toBeLessThan(stored.indexOf(asks[0]!));
    }, 180_000);

    // A default-engine run started before admission never named itself the thread's signal run, so the thread names
    // none when a deploy or crash stops it. Recovery still continues it on that free thread.
    it('a turn whose run never named itself on the thread, as before admission, is still recovered after its server died', async () => {
      const d = await start('default-auto');
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      await owner.kill();
      d.release('first');
      const memory = (await d.store.getStore('memory'))!;
      const workflows = (await d.store.getStore('workflows'))!;
      await memory.closeSignalRun({ threadId: d.thread.threadId, runId, consumedIds: [] });
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, "the dead turn's claim to lapse");

      const boot = await d.server('boot');
      boot.send({ cmd: 'recover-active' });
      const recovered = await boot.next('recovered-active', 90_000);
      expect(recovered.runs.map((run: { runId: string }) => run.runId)).toEqual([runId]);
      await until(
        async () => (await d.storedTexts()).some(text => text.startsWith('assistant:') && text.includes('noted')),
        'the recovered reply to be saved',
      );
      expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'boot']);
      const stored = await d.storedTexts();
      expect(stored.filter(text => text.startsWith('assistant:') && text.includes('noted'))).toHaveLength(1);
    }, 180_000);
  });

  describe('evented', () => {
    /** `owner` runs a turn and is killed while its model call is open, after the turn's loop saved its checkpoint. */
    const killedMidReply = async (d: Awaited<ReturnType<typeof deployment>>, owner: Server) => {
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      const workflows = (await d.store.getStore('workflows'))!;
      const loop = await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId });
      expect(loop?.status).toBe('running');
      const claim = await workflows.getRunOwnership({ runId });
      expect(claim?.live).toBe(true);
      await owner.kill();
      // The owner's call took the hold when it opened. The release keeps any later call of that turn from waiting.
      d.release('first');
      return { runId, generation: claim!.generation, workflows, memory: (await d.store.getStore('memory'))! };
    };
    const countIn = (stored: string[], role: string, text: string) =>
      stored.filter(entry => entry.startsWith(`${role}:`) && entry.includes(text)).length;

    // Recovery is off, so the stopped turn is continued only if the broker hands its step to another worker. The next
    // turn does not wait for that: once the dead server's claim lapses it takes the thread over.
    it('after a server dies mid-reply, a turn from another server runs once the dead claim has lapsed', async () => {
      const d = await start('evented');
      const { runId, generation, workflows, memory } = await killedMidReply(d, await d.server('owner'));

      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await next.next('done', 120_000);

      expect(done.error).toBeUndefined();
      expect(done.runId).not.toBe(runId);
      expect(done.reply).toBe('name-known:true');
      expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner']);
      expect(d.events('model-open', 'second').map(call => call.server)).toEqual(['next']);
      // Taken over through the stopped run's claim, at the next generation, which the new turn gave back.
      expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
      expect(await workflows.getRunOwnership({ runId })).toMatchObject({ generation: generation + 1, live: false });
      const stored = await d.storedTexts();
      expect(countIn(stored, 'user', 'name: my name is Arthur')).toBe(1);
      expect(countIn(stored, 'user', 'ask: what is my name?')).toBe(1);
      expect(countIn(stored, 'assistant', 'name-known:true')).toBe(1);
      expect(countIn(stored, 'assistant', 'noted')).toBe(0);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);

    // With automatic recovery, the turn from another server recovers the stopped turn itself once its claim lapses,
    // waits for it, and answers from its reply. That server starts after the kill, so no worker of its ran the stopped
    // turn's step and no boot of its saw the turn.
    it("with recovery on, after a server dies mid-reply, another server's turn recovers that reply first and reads it", async () => {
      const d = await start('evented');
      const auto = { RECOVERY_AUTO: '1' };
      const { runId } = await killedMidReply(d, await d.server('owner', auto));
      const survivor = await d.server('survivor', auto);

      survivor.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await survivor.next('done', 120_000);

      expect(done.error).toBeUndefined();
      expect(done.runId).not.toBe(runId);
      expect(done.reply).toBe('name-known:true');
      // The stopped turn's model call ran once more, on the survivor, to the end; the owner's never ended.
      expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'survivor']);
      const recovered = d.events('model-close', 'first');
      expect(recovered.map(call => [call.server, call.aborted])).toEqual([['survivor', false]]);
      const asked = d.events('model-open', 'second');
      expect(asked.map(call => call.noted)).toEqual([true]);
      expect(asked[0]!.at).toBeGreaterThan(recovered[0]!.at);
      expect(d.events('admitted-past')).toEqual([]);

      const stored = await d.storedTexts();
      expect(countIn(stored, 'user', 'name: my name is Arthur')).toBe(1);
      expect(countIn(stored, 'assistant', 'noted')).toBe(1);
      expect(countIn(stored, 'user', 'ask: what is my name?')).toBe(1);
      const reply = stored.findIndex(text => text.startsWith('assistant:') && text.includes('noted'));
      const ask = stored.findIndex(text => text.startsWith('user:') && text.includes('ask: what is my name?'));
      expect(reply).toBeLessThan(ask);
    }, 180_000);

    // The thread names a run whose server is gone. Turns started together on two servers both find it: one takes the
    // thread over, the other waits for that one and answers after it.
    it('two turns started together on two servers on a thread whose holder died: one takes it, the other waits and reads its reply', async () => {
      const d = await start('evented');
      const { runId, workflows, memory } = await killedMidReply(d, await d.server('owner'));
      await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, "the dead turn's claim to lapse");
      const [b, c] = await Promise.all([d.server('b'), d.server('c')]);

      b.send({ cmd: 'stream', text: 'ask: what is my name?' });
      c.send({ cmd: 'stream', text: 'queued: and now?' });
      const [second, third] = await Promise.all([b.next('done', 150_000), c.next('done', 150_000)]);

      expect([second.error, third.error]).toEqual([undefined, undefined]);
      expect(second.reply).toBe('name-known:true');
      expect(third.reply).toBe('queued answered');
      expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
      // One model call per turn, never two at once, the later one shown the earlier one's reply.
      const calls = d.events('model-open').filter(call => call.who !== 'first');
      expect(calls.map(call => call.who).sort()).toEqual(['Q', 'second']);
      const firstClose = d.events('model-close', calls[0]!.who)[0]!;
      expect(calls[1]!.at).toBeGreaterThan(firstClose.at);
      const replyOf = { second: 'name-known:true', Q: 'queued answered' } as Record<string, string>;
      expect(calls[1]!.replies).toEqual([replyOf[calls[0]!.who]]);
      const stored = await d.storedTexts();
      for (const text of ['name: my name is Arthur', 'ask: what is my name?', 'queued: and now?']) {
        expect(countIn(stored, 'user', text)).toBe(1);
      }
      expect(countIn(stored, 'assistant', 'name-known:true')).toBe(1);
      expect(countIn(stored, 'assistant', 'queued answered')).toBe(1);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      expect(await d.pendingSignals()).toEqual([]);
    }, 240_000);

    // The broker hands the dead server's unfinished step to a worker only after the next turn took the stopped run
    // over, so the step reaches a run whose claim moved to a later generation.
    it('a step the broker hands on after the next turn took over the stopped run is dropped and writes nothing', async () => {
      const d = await start('evented');
      const { runId, workflows, memory } = await killedMidReply(d, await d.server('owner'));
      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect((await next.next('done', 120_000)).error).toBeUndefined();
      const storedBefore = await d.storedTexts();
      const claimBefore = await workflows.getRunOwnership({ runId });
      const calls = d.events('model-open').length;

      const late = await d.server('late', { RECLAIM_IDLE_MS: '200' });
      await until(() => late.all('redelivered').length > 0, "the dead server's step to be handed on");
      await until(
        () => late.all('redelivery-settled').length >= late.all('redelivered').length,
        'every handed-on event to be settled',
      );

      expect(late.all('redelivered').map(event => event.event)).toContain('workflow.step.run');
      expect(late.all('redelivery-settled').map(event => event.how)).not.toContain('nack');
      expect(d.events('model-open').slice(calls)).toEqual([]);
      expect(await d.storedTexts()).toEqual(storedBefore);
      expect(countIn(storedBefore, 'assistant', 'noted')).toBe(0);
      expect(countIn(storedBefore, 'assistant', 'name-known:true')).toBe(1);
      expect(await workflows.getRunOwnership({ runId })).toEqual(claimBefore);
      expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });

  // Memory given as a function of the request (one database per tenant): each server resolves it with its own request's
  // context, and it throws without one.
  describe.each(ENGINES)('%s, memory given as a function', engine => {
    const perTenant = { FUNCTION_MEMORY: '1' };

    it('a turn started while another server runs one waits for it and reads its history', async () => {
      const d = await start(engine, perTenant);
      const [a, b] = await Promise.all([d.server('a'), d.server('b')]);
      d.hold('first');
      a.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      b.send({ cmd: 'stream', text: 'ask: what is my name?' });

      expect(await d.waitedOrWent('second')).toBe('waited');
      d.release('first');
      const [first, second] = await Promise.all([a.next('done'), b.next('done')]);
      expect(first).toMatchObject({ reply: 'noted' });
      expect(second).toMatchObject({ reply: 'name-known:true' });
    }, 180_000);

    it('a server that never saw the turn is shown it, sends it a message and stops it', async () => {
      const d = await start(engine, perTenant);
      const owner = await d.server('owner');
      // Two holds: the message cuts the first model call short, and the abort lands in the call that took it.
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      const port = await getFreePort();
      const cold = await d.server('cold', { PORT: String(port) });
      await waitForServerHttp(`http://localhost:${port}`);
      cold.send({ cmd: 'history' });
      expect(await cold.next('history')).toMatchObject({ activeRunId: runId });
      d.hold('first');
      cold.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await cold.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');

      const done = owner.next('done');
      const response = await fetch(`http://localhost:${port}/api/agents/support/threads/abort`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(d.thread),
        signal: AbortSignal.timeout(30_000),
      });
      expect({ status: response.status, body: await response.json() }).toEqual({
        status: 200,
        body: { aborted: true },
      });
      expect((await done).reply).toBe('');
      expect(cold.all('admission-refused')).toEqual([]);
    }, 180_000);

    it('an approval given on another server waits for the turn running there meanwhile, then runs once', async () => {
      const d = await start(engine, perTenant);
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      const [other, approver] = await Promise.all([d.server('other'), d.server('approver')]);
      d.hold('B');
      other.send({ cmd: 'stream', text: 'direct: hello' });
      await d.opened('B');
      await owner.kill();
      approver.send({ cmd: 'approve', runId });

      expect(await d.waitedOrWent('A-resumed')).toBe('waited');
      d.release('B');
      const [direct, approved] = await Promise.all([other.next('done'), approver.next('approved')]);
      expect(direct).toMatchObject({ reply: 'B aPaid=false' });
      expect(approved).toMatchObject({ reply: 'A paid' });
      expect(d.events('pay-executed')).toHaveLength(1);
    }, 180_000);
  });

  // A `readOnly` turn writes nothing to the thread, so it neither holds it nor waits for it.
  describe.each(ENGINES)('%s, a read-only turn', engine => {
    it('two run at once on other servers while a turn holds the thread, and neither is shown as its turn', async () => {
      const d = await start(engine);
      const [owner, reader, second] = await Promise.all([d.server('owner'), d.server('reader'), d.server('second')]);
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      d.hold('B');
      reader.send({ cmd: 'read', text: 'direct: hello' });
      await d.opened('B');
      second.send({ cmd: 'read', text: 'inner: hello' });
      expect(await second.next('done')).toMatchObject({ reply: 'inner answered' });
      second.send({ cmd: 'history' });
      expect(await second.next('history')).toMatchObject({ activeRunId: runId });
      d.release('B');
      expect(await reader.next('done')).toMatchObject({ reply: 'B aPaid=false' });

      expect(d.events('model-close', 'first')).toEqual([]);
      d.release('first');
      expect(await owner.next('done')).toMatchObject({ reply: 'noted' });
      expect(d.events('admission-refused')).toEqual([]);
      const stored = await d.storedTexts();
      expect(stored.some(text => text.includes('hello') || text.includes('answered'))).toBe(false);
    }, 180_000);

    it('does not hold the thread for a server watching it: a message there starts its own turn at once', async () => {
      const d = await start(engine);
      const [reader, watcher] = await Promise.all([d.server('reader'), d.server('watcher')]);
      watcher.send({ cmd: 'subscribe' });
      await until(() => watcher.all('sub')[0], 'the watcher to subscribe');
      d.hold('B');
      reader.send({ cmd: 'read', text: 'direct: hello' });
      await d.opened('B');
      watcher.send({ cmd: 'history' });
      expect(await watcher.next('history')).toMatchObject({ activeRunId: null });
      const done = watcher.next('done');
      watcher.send({ cmd: 'signal', idle: 'wake', text: 'name: my name is Arthur' });
      expect(await watcher.next('signal')).toMatchObject({ accepted: { action: 'wake' } });
      expect(await done).toMatchObject({ reply: 'noted' });

      expect(d.events('model-close', 'B')).toEqual([]);
      d.release('B');
      expect(await reader.next('done')).toMatchObject({ reply: 'B aPaid=false' });
    }, 180_000);

    it('a message queued behind it on its server is answered once after it', async () => {
      const d = await start(engine);
      const reader = await d.server('reader');
      d.hold('B');
      reader.send({ cmd: 'read', text: 'direct: hello' });
      await d.opened('B');
      reader.send({ cmd: 'queue', text: 'queued: and then?' });
      expect((await reader.next('queued')).error).toBeUndefined();
      d.release('B');
      expect(await reader.next('done')).toMatchObject({ reply: 'B aPaid=false' });

      const answered = await d.closed('Q');
      expect(answered.at).toBeGreaterThan((await d.closed('B')).at);
      // By the end of a later turn, a second answer would have been asked for too.
      reader.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect((await reader.next('done')).error).toBeUndefined();
      expect(d.events('model-open', 'Q')).toHaveLength(1);
    }, 180_000);

    it('started by a tool of the turn that holds the thread runs inside it', async () => {
      const d = await start(engine);
      const server = await d.server('server', { NEST_READONLY: '1' });
      const nested = server.next('nested');
      server.send({ cmd: 'stream', text: 'nest: start a turn from the tool' });
      expect(await nested).toMatchObject({ admitted: true, reply: 'inner answered' });
      expect(await server.next('done')).toMatchObject({ reply: 'nest done' });
      expect(d.events('admission-refused')).toEqual([]);
    }, 180_000);
  });

  describe.each(ENGINES)('%s', engine => {
    const ends = new Set(['finish', 'error', 'abort', 'thread-run-status']);
    const endsOf = (server: Server, runId: string) =>
      server.all('sub').filter(event => event.runId === runId && ends.has(event.part));

    // A client watching the thread from a replica that never ran or saw the turn. Who runs the thread is read from the
    // thread's signal run, not the thread lease.
    it('a client subscribed on a server that never saw the turn follows it to its end, and its history names the run only while it runs', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      // Started only now, so it never saw the run.
      const watcher = await d.server('watcher');
      watcher.send({ cmd: 'subscribe' });
      expect(await watcher.next('sub')).toMatchObject({ part: 'thread-history', activeRunId: runId });
      d.release('first');

      expect(await owner.next('done')).toMatchObject({ runId, reply: 'noted' });
      await until(
        () => endsOf(watcher, runId).some(event => event.part === 'thread-run-status'),
        'the watcher to see the end',
      );
      const seen = watcher.all('sub').filter(event => event.runId === runId);
      expect(seen.filter(event => event.part === 'text-delta').map(event => event.text)).toEqual(['noted']);
      expect(endsOf(watcher, runId).map(event => [event.part, event.status])).toEqual([
        ['finish', undefined],
        ['thread-run-status', 'success'],
      ]);
      watcher.send({ cmd: 'history' });
      expect(await watcher.next('history')).toMatchObject({ activeRunId: null });
    }, 180_000);

    // #31622: a deploy stops a server in the same tick a message woke the thread there, before the send was answered.
    // Shutdown waits for that wake and drains the turn it started, so the message is answered and the thread is free.
    it.each(['an instance', 'a function'])(
      'a message that woke a turn as its server began to shut down is answered once, and the next turn on another server reads it (memory is %s)',
      async memoryIs => {
        const d = await start(engine, MEMORY[memoryIs]);
        const [stopping, other] = await Promise.all([d.server('stopping'), d.server('other')]);
        for (const server of [stopping, other]) {
          server.send({ cmd: 'subscribe' });
          await server.next('sub');
        }
        stopping.send({ cmd: 'signal', idle: 'wake', shutdown: true, text: 'name: my name is Arthur' });
        const { accepted } = await stopping.next('signal');
        expect(accepted).toMatchObject({ action: 'wake' });
        await until(() => stopping.exited, 'the stopping server to exit');

        const { runId } = accepted;
        const memory = (await d.store.getStore('memory'))!;
        const workflows = (await d.store.getStore('workflows'))!;
        expect(await memory.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
        expect((await workflows.getRunOwnership({ runId }))?.live ?? false).toBe(false);
        await until(
          () => endsOf(other, runId).some(event => event.part === 'thread-run-status'),
          'the client on the other server to see the end',
        );
        expect(endsOf(other, runId).map(event => [event.part, event.status])).toEqual([
          ['finish', undefined],
          ['thread-run-status', 'success'],
        ]);

        other.send({ cmd: 'stream', text: 'ask: what is my name?' });
        expect(await other.next('done')).toMatchObject({ reply: 'name-known:true' });
        expect(d.events('model-open', 'second').map(call => call.replies)).toEqual([['noted']]);
        const stored = await d.storedTexts();
        expect(stored.filter(text => text.includes('name: my name is Arthur'))).toHaveLength(1);
        expect(stored.filter(text => text.startsWith('assistant:') && text.includes('noted'))).toHaveLength(1);
      },
      180_000,
    );

    // The turn's server dies mid-reply. While the run's claim is live something may still continue it, so the client
    // is told nothing about its end; it is told after the claim lapsed. The next turn runs, and where recovery is on
    // (default-auto) the dead turn's reply is recovered once and reaches the client. Whether the client is also told of
    // an error at the lapse is not specified here: main's lease path tells it so on every engine.
    it("a client on another server is told nothing of a dead server's turn ending while its claim is live, and the thread moves on after", async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      // Started once the turn's model call is open on the owner, so no step of the turn runs on it.
      const watcher = await d.server('watcher');
      watcher.send({ cmd: 'subscribe' });
      expect(await watcher.next('sub')).toMatchObject({ part: 'thread-history', activeRunId: runId });
      await owner.kill();
      // The owner's call took the hold when it opened. The release keeps a recovered call from waiting on a hold.
      d.release('first');

      const workflows = (await d.store.getStore('workflows'))!;
      let lastLiveAt = 0;
      await until(async () => {
        const readAt = Date.now();
        if (!(await workflows.getRunOwnership({ runId }))?.live) return true;
        lastLiveAt = readAt;
        return false;
      }, "the dead server's claim to lapse");
      expect(lastLiveAt).toBeGreaterThan(0);

      watcher.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await watcher.next('done', 120_000);
      expect(done.error).toBeUndefined();
      expect(done.reply).toMatch(/^name-known:/);
      await until(() => endsOf(watcher, runId).length > 0, 'the dead turn to end for the client');
      expect(endsOf(watcher, runId)[0]!.at).toBeGreaterThan(lastLiveAt);
      const stored = await d.storedTexts();
      const count = (role: string, text: string) =>
        stored.filter(entry => entry.startsWith(`${role}:`) && entry.includes(text)).length;
      expect(count('user', 'ask: what is my name?')).toBe(1);
      expect(count('assistant', done.reply)).toBe(1);
      if (engine !== 'default-auto') return;

      expect(count('assistant', 'noted')).toBe(1);
      await until(
        () => endsOf(watcher, runId).some(event => event.status === 'success'),
        'the recovered turn to end for the client',
      );
      const recovered = watcher.all('sub').filter(event => event.runId === runId && event.part === 'text-delta');
      expect(recovered.map(event => event.text)).toEqual(['noted']);
    }, 240_000);
  });

  // A turn can fail between getting its thread and starting: its history can't be read, an input processor throws.
  describe.each(ENGINES)('%s, a turn that fails before it starts', engine => {
    // At the default lease TTL, whose recheck of the holder's claim comes 15 s after the wait began.
    const defaultTtl = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: undefined };

    it('gives the thread to a turn waiting on another server at once, and clients never hear of it', async () => {
      const d = await start(engine, { HOLD_PREPARE: '1' });
      const [failing, waiter] = await Promise.all([d.server('failing', defaultTtl), d.server('waiter', defaultTtl)]);
      waiter.send({ cmd: 'subscribe' });
      await until(() => waiter.all('sub')[0], 'the client to follow the thread');
      d.hold('prepare');
      failing.send({ cmd: 'stream', text: 'direct: hello' });
      await until(() => failing.all('preparing')[0], 'the turn to get the thread');
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const failed = failing.next('done');
      const done = waiter.next('done');
      await until(() => waiter.all('admission-refused')[0], 'the other turn to wait');
      d.release('prepare');

      expect((await failed).error?.message).toMatch(/processor error/i);
      const failedAt = failing.all('done')[0]!.at;
      expect(await done).toMatchObject({ reply: 'name-known:false' });
      expect(d.events('model-open').map(call => call.who)).toEqual(['second']);
      expect(d.events('model-open', 'second')[0]!.at - failedAt).toBeLessThan(5_000);
      const { runId } = waiter.all('done')[0]!;
      await until(() => waiter.all('sub').some(event => event.status === 'success'), 'the client to see the end');
      const runs = waiter.all('sub').flatMap(event => (event.runId ? [event.runId] : []));
      expect([...new Set(runs)]).toEqual([runId]);
    }, 180_000);

    it.each(['answered by the next turn', 'cancelled'])(
      'leaves the stored message it was for waiting, to be %s once',
      async then => {
        const d = await start(engine, { HOLD_PREPARE: '1' });
        const [one, two] = await Promise.all([d.server('one'), d.server('two')]);
        d.hold('first');
        one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
        await d.opened('first');
        two.send({ cmd: 'queue', text: 'queued: and then?' });
        const { id } = await two.next('queued');
        d.hold('prepare');
        d.release('first');
        await until(() => d.events('preparing')[0], 'the follow-up to get the thread');
        d.release('prepare');

        await until(async () => (await d.pendingSignals()).length === 1, 'the message to wait again', 20_000);
        expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
        if (then === 'cancelled') {
          one.send({ cmd: 'cancel', ids: [id] });
          expect(await one.next('cancelled')).toMatchObject({ ids: [id] });
        }
        two.send({ cmd: 'stream', text: 'ask: what is my name?' });
        expect((await two.next('done')).error).toBeUndefined();
        const asked = d.events('model-open').filter(call => call.asked.includes('queued: and then?'));
        expect(asked).toHaveLength(then === 'cancelled' ? 0 : 1);
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );
  });

  // A server that follows the thread waits for the turn it sees running elsewhere, and hears the thread's past turns again.
  describe.each(ENGINES)('%s', engine => {
    it('a turn that waits on a thread with many past turns reads its holder a few times, and runs when the thread is free', async () => {
      const d = await start(engine);
      const [owner, waiter] = await Promise.all([d.server('owner'), d.server('waiter', { REPORT_HOLDER_READS: '1' })]);
      waiter.send({ cmd: 'subscribe' });
      await until(() => waiter.all('sub')[0], 'the client to follow the thread');
      for (let turn = 0; turn < 10; turn++) {
        owner.send({ cmd: 'stream', text: 'direct: hello' });
        expect((await owner.next('done')).error).toBeUndefined();
      }
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      const { runId } = owner.all('started').at(-1)!;
      await until(() => waiter.all('sub').some(event => event.runId === runId), 'the client to see the turn');

      const before = waiter.all('holder-read').length;
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = waiter.next('done');
      // Every past event is delivered by then, and the turn is still waiting.
      await new Promise(resolve => setTimeout(resolve, 2_000));
      expect(d.events('model-open', 'second')).toEqual([]);
      const reads = waiter.all('holder-read').length - before;
      d.release('first');
      expect(await done).toMatchObject({ reply: 'name-known:true' });
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(6);
    }, 180_000);
  });

  // A deploy stops a server that has a turn waiting for the thread.
  describe.each(ENGINES)('%s', engine => {
    it('a turn waiting on a server that is stopping never gets the thread, and the next turn elsewhere runs at once', async () => {
      const d = await start(engine);
      const [owner, stopping] = await Promise.all([d.server('owner'), d.server('stopping')]);
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      stopping.send({ cmd: 'stream', text: 'direct: hello' });
      await until(() => stopping.all('admission-refused')[0], 'the turn to wait');
      // Work in flight on the stopping server keeps its shutdown draining.
      d.hold('inner');
      stopping.send({ cmd: 'read', text: 'inner: hello' });
      await d.opened('inner');
      const failed = until(() => stopping.all('done').find(event => event.error), 'the waiting turn to be refused');
      stopping.send({ cmd: 'shutdown' });
      const first = owner.next('done');
      d.release('first');
      expect(await first).toMatchObject({ reply: 'noted' });

      expect((await failed).error?.id).toBe('DURABLE_AGENT_EXECUTION_ABANDONED');
      expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      owner.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect(await owner.next('done')).toMatchObject({ reply: 'name-known:true' });
      expect(d.events('model-open', 'B')).toEqual([]);
      d.release('inner');
    }, 180_000);
  });

  // A turn that finds its thread taken waits and runs when it can, whichever agent holds the thread and whatever became
  // of the holder: it never fails because the thread is taken.
  describe.each(ENGINES)('%s', engine => {
    it.each(['another server', 'the same server'])(
      'a turn of another agent on %s runs while an approval is pending, and the approved tool runs once after it',
      async where => {
        const d = await start(engine);
        const owner = await d.server('owner');
        const other = where === 'the same server' ? owner : await d.server('other');
        owner.send({ cmd: 'park', text: 'pay: the invoice' });
        const { runId } = await owner.next('parked');
        const workflows = (await d.store.getStore('workflows'))!;
        await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, 'the parked turn to settle');
        const { generation, ownerId } = (await workflows.getRunOwnership({ runId }))!;

        other.send({ cmd: 'stream', agent: 'billing', text: 'direct: hello' });
        const direct = await other.next('done', 30_000);
        expect(direct.error).toBeUndefined();
        expect(direct.reply).toBe('B aPaid=false');
        expect(d.events('pay-executed')).toEqual([]);
        // The approval may never come: what the takeover left behind can be cleaned up, and still refuses a late write
        // of the execution that asked.
        expect(await d.memoryFence(runId)).toEqual({ generation: generation + 1, retired: true });
        await expect(
          (await d.store.getStore('memory'))!.updateThread({
            id: d.thread.threadId,
            title: 'late',
            metadata: {},
            fence: { runId, generation, ownerId },
          }),
        ).rejects.toMatchObject({ name: 'RunFenceConflictError' });

        owner.send({ cmd: 'approve', runId });
        expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
        expect(d.events('pay-executed')).toHaveLength(1);
        expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
        expect(await d.pendingSignals()).toEqual([]);
      },
      180_000,
    );

    // A turn that asks for an approval gives up the thread to a turn already waiting for it, not only to later ones. At
    // the default lease TTL, whose recheck comes 15 s after the wait began.
    describe('a turn asks for an approval while others wait for the thread', () => {
      /** With `holdPrepare`, the first turn that waited gets the thread, is held there, and then fails to start. */
      const parkWithWaiters = async (
        waiters: Array<{ on: 'other' | 'third' | 'owner'; cmd: object }>,
        holdPrepare = false,
      ) => {
        const d = await start(engine, holdPrepare ? { HOLD_PREPARE: '1' } : undefined);
        const ttl = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: undefined };
        const owner = await d.server('owner', ttl);
        d.hold('A-ask');
        owner.send({ cmd: 'park', text: 'pay: the invoice' });
        await d.opened('A-ask');
        // Started only now, so no worker of theirs runs a step of the turn that asks.
        const labels = [...new Set(waiters.map(waiter => waiter.on))].filter(label => label !== 'owner');
        const started = await Promise.all(labels.map(label => d.server(label, ttl)));
        const servers = Object.fromEntries([['owner', owner], ...labels.map((label, i) => [label, started[i]!])]);
        for (const { on, cmd } of waiters) servers[on]!.send({ cmd: 'stream', ...cmd });
        const remote = waiters.filter(waiter => waiter.on !== 'owner').length;
        await until(
          () => new Set(d.events('admission-refused').map(event => event.runId)).size >= remote,
          'the later turns to wait',
        );
        // A turn on the owner waits in its thread runtime, before it asks the store: it is past that once it answers.
        if (remote < waiters.length) {
          owner.send({ cmd: 'history' });
          await owner.next('history');
        }
        const parked = owner.next('parked');
        if (holdPrepare) d.hold('prepare');
        d.release('A-ask');
        return { d, owner, servers, parked, asked: async () => (await d.closed('A-ask')).at };
      };
      const settled = async (d: Awaited<ReturnType<typeof deployment>>) => {
        const memory = (await d.store.getStore('memory'))!;
        await until(
          async () => (await memory.getSignalRun({ threadId: d.thread.threadId })) === null,
          'the thread to be free',
        );
        expect(await d.pendingSignals()).toEqual([]);
        expect(d.events('pay-executed')).toHaveLength(1);
      };
      /** No model call opened while another was open. */
      const oneAtATime = (d: Awaited<ReturnType<typeof deployment>>) => {
        const opens = d.events('model-open');
        const closes = d.events('model-close');
        for (let i = 1; i < opens.length; i++) expect(opens[i]!.at).toBeGreaterThanOrEqual(closes[i - 1]!.at);
      };

      it.each([
        ['another server', 'support'],
        ['another server', 'billing'],
        ['the same server', 'support'],
        ['the same server', 'billing'],
      ])(
        'a turn waiting on %s (agent %s) runs at once, and the approval works after it',
        async (where, agent) => {
          const on = where === 'the same server' ? 'owner' : 'other';
          const { d, owner, servers, parked, asked } = await parkWithWaiters([
            { on, cmd: { agent, text: 'direct: hello' } },
          ]);
          const { runId } = await parked;
          const done = await until(() => servers[on]!.all('done')[0], 'the waiting turn to end', 30_000);
          expect(done.error).toBeUndefined();
          expect(done.reply).toBe('B aPaid=false');
          expect((await d.opened('B')).at - (await asked())).toBeLessThan(5_000);
          expect(d.events('pay-executed')).toEqual([]);

          owner.send({ cmd: 'approve', runId });
          expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
          oneAtATime(d);
          await settled(d);
        },
        180_000,
      );

      // The turn that waited is the running reply now, on every server: a stop is for it, not for the run it waited for.
      it.each([
        ['the abort route', 'owner', undefined],
        ['the abort route', 'other', undefined],
        ['abortThreadStream()', 'owner', 'abortThreadStream'],
        ['a subscription', 'owner', 'subscription'],
      ])(
        'a stop through %s on the server %s stops the turn that waited, and the approval works after it',
        async (_, asked, via) => {
          const { d, owner, servers, parked } = await parkWithWaiters([
            { on: 'other', cmd: { text: 'direct: hello' } },
          ]);
          d.hold('B');
          const { runId } = await parked;
          await d.opened('B');
          const server = servers[asked]!;
          if (via === 'subscription') {
            server.send({ cmd: 'subscribe' });
            await until(() => server.all('sub')[0], 'the client to follow the thread');
          }
          const stopped = servers.other!.next('done');
          server.send({ cmd: 'abort', ...d.thread, via });
          expect(await server.next('abort')).toMatchObject({ aborted: true });
          expect(await d.closed('B')).toMatchObject({ aborted: true });
          expect((await stopped).reply).toBe('');

          owner.send({ cmd: 'approve', runId });
          expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
          await settled(d);
        },
        180_000,
      );

      it.each([
        ['the abort route', undefined],
        ['abortThreadStream()', 'abortThreadStream'],
        ['a subscription', 'subscription'],
      ])(
        'a stop through %s while the approval holds the thread cancels it',
        async (_, via) => {
          const { d, owner, parked } = await parkWithWaiters([]);
          const { runId } = await parked;
          if (via === 'subscription') {
            owner.send({ cmd: 'subscribe' });
            await until(() => owner.all('sub')[0], 'the client to follow the thread');
          }
          owner.send({ cmd: 'abort', ...d.thread, via });
          await owner.next('abort');
          const memory = (await d.store.getStore('memory'))!;
          await until(
            async () => (await memory.getSignalRun({ threadId: d.thread.threadId })) === null,
            'the thread to be free',
          );
          owner.send({ cmd: 'approve', runId });
          expect((await owner.next('approved')).error).toBeDefined();
          expect(d.events('pay-executed')).toEqual([]);
          owner.send({ cmd: 'stream', text: 'direct: hello' });
          expect(await owner.next('done')).toMatchObject({ reply: 'B aPaid=false' });
        },
        180_000,
      );

      // The turn that waited has the thread and is still preparing: no client has heard of it yet.
      it.each([
        ['the abort route', undefined],
        ['abortThreadStream()', 'abortThreadStream'],
        ['a subscription', 'subscription'],
      ])(
        'a stop through %s before the turn that waited is announced leaves the approval answerable',
        async (_, via) => {
          const { d, owner, servers, parked } = await parkWithWaiters(
            [{ on: 'other', cmd: { text: 'direct: hello' } }],
            true,
          );
          const { runId } = await parked;
          await until(() => servers.other!.all('preparing')[0], 'the turn that waited to get the thread');
          if (via === 'subscription') {
            owner.send({ cmd: 'subscribe' });
            await until(() => owner.all('sub')[0], 'the client to follow the thread');
          }
          owner.send({ cmd: 'abort', ...d.thread, via });
          expect(await owner.next('abort')).toMatchObject({ aborted: true });
          const ended = servers.other!.next('done');
          d.release('prepare');
          await ended;
          expect(d.events('model-open', 'B')).toEqual([]);

          owner.send({ cmd: 'approve', runId });
          expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
          await settled(d);
        },
        180_000,
      );

      it('an approval given while the waiting turn runs waits for it', async () => {
        const { d, owner, servers, parked } = await parkWithWaiters([{ on: 'other', cmd: { text: 'direct: hello' } }]);
        d.hold('B');
        const { runId } = await parked;
        await d.opened('B');
        const refused = owner.all('admission-refused').length;
        owner.send({ cmd: 'approve', runId });
        await until(() => owner.all('admission-refused').length > refused, 'the approval to wait');
        d.release('B');
        const approved = await until(() => owner.all('approved')[0], 'the approval to run', 30_000);
        expect(approved.reply).toBe('A paid');
        expect((await until(() => servers.other!.all('done')[0], 'the turn to end')).error).toBeUndefined();
        expect((await d.opened('A-resumed')).at - (await d.closed('B')).at).toBeLessThan(5_000);
        oneAtATime(d);
        await settled(d);
      }, 180_000);

      // The approval is sent as its prompt arrives, while the waiting turn takes the thread over: either goes first.
      it.each(['other', 'owner'] as const)(
        'an approval given at once beside a turn waiting on server %s: both run once, one after the other',
        async on => {
          const { d, owner, servers, parked } = await parkWithWaiters([{ on, cmd: { text: 'direct: hello' } }]);
          const { runId, at } = await parked;
          owner.send({ cmd: 'approve', runId });
          const approved = await until(() => owner.all('approved')[0], 'the approval to run', 60_000);
          const done = await until(() => servers[on]!.all('done')[0], 'the turn to end', 60_000);
          expect(approved.reply).toBe('A paid');
          expect(done.error).toBeUndefined();
          expect(Math.max(approved.at, done.at) - at).toBeLessThan(10_000);
          oneAtATime(d);
          await settled(d);
        },
        180_000,
      );

      it('two waiting turns run one after another, each reading the one before it', async () => {
        const { d, owner, servers, parked, asked } = await parkWithWaiters([
          { on: 'other', cmd: { text: 'direct: hello' } },
          { on: 'third', cmd: { text: 'queued: and now?' } },
        ]);
        const { runId } = await parked;
        const [b, q] = await Promise.all(
          ['other', 'third'].map(on => until(() => servers[on]!.all('done')[0], `the turn on ${on}`, 60_000)),
        );
        expect([b!.error, q!.error]).toEqual([undefined, undefined]);
        expect(Math.max(b!.at, q!.at) - (await asked())).toBeLessThan(10_000);
        const [firstTurn, secondTurn] = d.events('model-open').filter(call => ['B', 'Q'].includes(call.who));
        expect(secondTurn!.replies).toContain(firstTurn!.who === 'B' ? 'B aPaid=false' : 'queued answered');
        owner.send({ cmd: 'approve', runId });
        expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
        oneAtATime(d);
        await settled(d);
      }, 180_000);

      // The run announces that it parked a second time, once it gave up its claim. An approval can be faster than that:
      // the announcement then reaches servers on which the run already runs again, and must not park it there.
      it.each(['owner', 'other'])(
        'a run approved on server %s before it was heard to let go of the thread still counts as running there',
        async on => {
          const d = await start(engine);
          const labels = ['owner', 'other', 'watcher'];
          const servers = Object.fromEntries(
            await Promise.all(labels.map(async label => [label, await d.server(label, { LATE_PARK: '1' })] as const)),
          );
          const [owner, approver, watcher] = [servers.owner!, servers[on]!, servers.watcher!];
          for (const server of Object.values(servers)) {
            const history = server.next('sub');
            server.send({ cmd: 'subscribe' });
            await history;
          }
          const parked = owner.next('parked');
          owner.send({ cmd: 'park', text: 'pay: the invoice' });
          const { runId } = await parked;
          await until(() => d.events('park-repeat-held')[0], 'the run to let go of the thread');
          d.hold('A-resumed');
          approver.send({ cmd: 'approve', runId });
          await d.opened('A-resumed');
          const heard = new Map(Object.values(servers).map(server => [server, server.all('park-heard').length]));
          d.release('park-repeat');
          await until(
            () => [...heard].every(([server, before]) => before > 0 && server.all('park-heard').length >= 2 * before),
            'every server to hear it',
          );

          // A server that stops says of each run it held whether it waits for an approval or was cut off. On evented
          // another server goes on with the run instead.
          approver.send({ cmd: 'shutdown' });
          await until(() => approver.exited, 'the server to stop', 30_000);
          const statuses = () =>
            watcher.all('sub').flatMap(part => (part.runId === runId && part.status ? [part.status] : []));
          if (engine !== 'evented') await until(() => statuses().length > 1, 'the client to be told', 10_000);
          expect(statuses().slice(0, 2)).toEqual(engine === 'evented' ? ['suspended'] : ['suspended', 'interrupted']);
          expect(d.events('pay-executed')).toHaveLength(1);
        },
        180_000,
      );

      // Not waiting yet: the turn is sent as the prompt arrives, and may find the asking turn a moment before it lets go.
      it('a turn sent as the approval prompt arrives runs at once', async () => {
        const { d, servers, parked, owner } = await parkWithWaiters([{ on: 'other', cmd: { text: 'direct: hello' } }]);
        const { runId, at } = await parked;
        owner.send({ cmd: 'stream', text: 'queued: and now?' });
        const late = await until(() => owner.all('done')[0], 'the late turn to end', 60_000);
        expect(late.error).toBeUndefined();
        expect((await until(() => servers.other!.all('done')[0], 'the turn to end')).error).toBeUndefined();
        expect(late.at - at).toBeLessThan(10_000);
        owner.send({ cmd: 'approve', runId });
        expect(await owner.next('approved')).toMatchObject({ reply: 'A paid' });
        oneAtATime(d);
        await settled(d);
      }, 180_000);
    });

    // The dead turn took a message, and its saved state no longer says which. The message goes to the next turn: shown
    // twice is better than lost, and either is better than a thread that never answers again.
    it('a turn runs past an ended turn whose taken messages cannot be told, and is handed them again', async () => {
      const d = await start(engine);
      const owner = await d.server('owner');
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      const { runId } = await owner.next('started');
      await d.opened('first');
      // The message cuts the held call short; the call that takes it is held in turn.
      d.hold('first');
      owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');
      await owner.kill();
      const workflows = (await d.store.getStore('workflows'))!;
      const loop = { workflowName: 'durable-agentic-loop', runId };
      const saved = await workflows.loadWorkflowSnapshot(loop);
      const input = { ...(saved?.context as any)?.input, agentId: 'support', signalsStored: true };
      await workflows.deleteWorkflowRunById({ ...loop, workflowName: 'durable-agentic-execution' });
      // Replaced rather than updated: the store keeps the state of a run it still has as running.
      await workflows.deleteWorkflowRunById(loop);
      await workflows.persistWorkflowSnapshot({
        ...loop,
        snapshot: { ...saved!, status: 'failed', value: undefined as any, context: { input } as any },
      });

      expect((await workflows.loadWorkflowSnapshot(loop))?.status).toBe('failed');
      const next = await d.server('next');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const done = await next.next('done', 60_000);
      expect(done.error).toBeUndefined();
      expect(d.events('model-open', 'second').some(call => call.signal)).toBe(true);
      expect(await d.pendingSignals()).toEqual([]);
      expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
    }, 180_000);

    // Both turns find the parked turn. The loser reads it while the winner is taking it over, so the run it waits for
    // never ends: only the winner's own start and end can wake it. At the default lease TTL, whose recheck comes 15 s
    // after the wait began.
    it('of two turns that find the same stale holder, the one that lost runs as soon as the winner ends', async () => {
      const d = await start(engine);
      const defaultTtl = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: undefined };
      const [owner, b, c] = await Promise.all([
        d.server('owner', defaultTtl),
        d.server('b', defaultTtl),
        d.server('c', defaultTtl),
      ]);
      owner.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await owner.next('parked');
      const workflows = (await d.store.getStore('workflows'))!;
      await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, 'the parked turn to settle');

      d.hold('admit-past');
      b.send({ cmd: 'stream', text: 'ask: what is my name?' });
      await until(() => b.all('admitting-past')[0], 'the winner to take the parked turn over');
      c.send({ cmd: 'stream', text: 'queued: and now?' });
      await until(() => c.all('admission-refused')[0], 'the loser to be refused');
      d.release('admit-past');
      const [second, third] = await Promise.all([b.next('done'), c.next('done')]);

      expect([second.error, third.error]).toEqual([undefined, undefined]);
      const [winnerClose, loserOpen] = [await d.closed('second'), await d.opened('Q')];
      expect(loserOpen.replies).toContain(second.reply);
      expect(loserOpen.at).toBeGreaterThan(winnerClose.at);
      expect(loserOpen.at - winnerClose.at).toBeLessThan(5_000);
    }, 180_000);

    // The end of a stopped or failed turn is announced on its own path, not by the turn's last step. At the default
    // lease TTL, as above.
    it.each(['is stopped', 'fails'])(
      'a turn waiting for one that %s runs as soon as that one ends',
      async how => {
        const d = await start(engine);
        const defaultTtl = { MASTRA_AGENT_THREAD_LEASE_TTL_MS: undefined };
        const [owner, waiter] = await Promise.all([
          d.server('owner', { ...defaultTtl, ...(how === 'fails' ? { FAIL_REPLY_SAVE: '1' } : {}) }),
          d.server('waiter', { ...defaultTtl, ...(engine === 'evented' ? { NO_WORKERS: '1' } : {}) }),
        ]);
        d.hold('first');
        owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
        await d.opened('first');
        waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
        expect(await d.waitedOrWent('second')).toBe('waited');
        if (how === 'fails') d.release('first');
        else owner.send({ cmd: 'abort', ...d.thread });

        const done = await waiter.next('done');
        expect(done.error).toBeUndefined();
        expect((await d.opened('second')).at - (await d.closed('first')).at).toBeLessThan(5_000);
      },
      180_000,
    );

    // Google Cloud Pub/Sub has no leases. A server that dies there publishes no end either, so the waiting turn must
    // find out from the dead turn's claim.
    it('on a broker without leases, a turn waiting for a server that dies runs once its claim has lapsed', async () => {
      const d = await start(engine);
      const leaseless = { NO_LEASES: '1' };
      const owner = await d.server('owner', leaseless);
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      // Started only now, so no worker of its ran a step of the turn, which would keep the turn's claim live.
      const waiter = await d.server('waiter', leaseless);
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect(await d.waitedOrWent('second')).toBe('waited');
      await owner.kill();
      d.release('first');

      const done = await waiter.next('done', 60_000);
      expect(done.error).toBeUndefined();
      expect(done.reply).toBe('name-known:true');
    }, 180_000);
  });

  // How a run holds its thread depends on the run, not on the agent the client subscribed through: a call without a
  // resource and a plain agent's run take the thread lease.
  describe.each(ENGINES)('%s, a client on another server', engine => {
    const textOf = (server: Server, runId: string) =>
      server
        .all('sub')
        .filter(event => event.runId === runId && event.part === 'text-delta')
        .map(event => event.text);
    it.each([
      ['a call without a resource', { noResource: true }, { noResource: true }],
      ["a plain agent's turn, seen through a durable agent", { agent: 'plain' }, {}],
      ["a durable agent's turn, seen through a plain agent", {}, { agent: 'plain' }],
    ])(
      'reads the parts of %s as they come, and is shown it as the running turn',
      async (_, turn, client) => {
        const d = await start(engine);
        d.takesThreadLease = true;
        const [owner, watcher] = await Promise.all([d.server('owner'), d.server('watcher', { NO_WORKERS: '1' })]);
        watcher.send({ cmd: 'subscribe', ...client });
        await until(() => watcher.all('sub')[0], 'the watcher to subscribe');
        owner.send({ cmd: 'stream', text: 'live: tell me', ...turn });
        const { runId } = await owner.next('started');
        const done = owner.next('done');

        await until(() => textOf(watcher, runId).length > 0, 'the first part', 15_000);
        // Started only now, so it never saw the run.
        const late = await d.server('late', { NO_WORKERS: '1' });
        for (const server of [watcher, late]) {
          server.send({ cmd: 'history', ...client });
          expect(await server.next('history')).toMatchObject({ activeRunId: runId });
        }
        expect(owner.all('done')).toEqual([]);
        d.release('live');
        expect(await done).toMatchObject({ reply: 'one two' });
        await until(
          () => watcher.all('sub').some(event => event.runId === runId && event.status === 'success'),
          'the watcher to see the end',
        );
        expect(textOf(watcher, runId)).toEqual(['one', ' two']);
        watcher.send({ cmd: 'history', ...client });
        expect(await watcher.next('history')).toMatchObject({ activeRunId: null });
        // A durable agent's turn on a resource's thread takes no lease, whoever watches it.
        if (!('agent' in turn) && !('noResource' in turn)) expect(owner.all('thread-lease')).toEqual([]);
      },
      180_000,
    );

    it('reads the parts of a read-only turn as they come, and a message it sends meanwhile starts its own turn', async () => {
      const d = await start(engine);
      // Every step runs on the reader's server, so none of the read-only turn's parts are the watcher's own.
      const [reader, watcher] = await Promise.all([d.server('reader'), d.server('watcher', { NO_WORKERS: '1' })]);
      watcher.send({ cmd: 'subscribe' });
      await until(() => watcher.all('sub')[0], 'the watcher to subscribe');
      reader.send({ cmd: 'read', text: 'live: tell me' });
      const { runId } = await reader.next('started');
      const done = reader.next('done');
      await until(() => textOf(watcher, runId).length > 0, 'the first part', 15_000);
      watcher.send({ cmd: 'history' });
      expect(await watcher.next('history')).toMatchObject({ activeRunId: null });
      const own = watcher.next('done');
      watcher.send({ cmd: 'signal', text: 'name: my name is Arthur' });
      expect(await watcher.next('signal')).toMatchObject({ accepted: { action: 'wake' } });
      const { runId: ownRunId, reply } = await own;
      expect(reply).toBe('noted');
      expect(reader.all('done')).toEqual([]);
      d.release('live');
      expect(await done).toMatchObject({ reply: 'one two' });
      // A client reads one run at a time: the turn started meanwhile follows the one it was reading.
      await until(() => textOf(watcher, ownRunId).length > 0, 'the own turn');
      expect(textOf(watcher, runId)).toEqual(['one', ' two']);
      expect(textOf(watcher, ownRunId)).toEqual(['noted']);
    }, 180_000);

    // The user stops the reply that runs, whichever server is asked; the turn waiting behind it then runs.
    it.each([
      ['where the reply runs', 'owner'],
      ['where the other turn waits', 'waiter'],
      ['that saw neither', 'cold'],
    ])(
      'stops the running reply and not the turn waiting behind it, asked on the server %s',
      async (_, asked) => {
        const d = await start(engine);
        const [owner, waiter] = await Promise.all([d.server('owner'), d.server('waiter')]);
        d.hold('first');
        owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
        const running = owner.next('done');
        await d.opened('first');
        waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
        const waited = waiter.next('done');
        expect(await d.waitedOrWent('second')).toBe('waited');
        const server = { owner, waiter, cold: undefined }[asked] ?? (await d.server('cold', { NO_WORKERS: '1' }));
        server.send({ cmd: 'abort', ...d.thread });
        expect(await server.next('abort')).toMatchObject({ aborted: true });

        expect(await d.closed('first')).toMatchObject({ aborted: true });
        expect((await running).reply).toBe('');
        const second = await waited;
        expect(second.error).toBeUndefined();
        expect(second.reply).toMatch(/^name-known:/);
        expect(d.events('model-close', 'second').map(call => call.aborted)).toEqual([false]);
      },
      180_000,
    );

    it('stops the running reply and not the turn waiting behind it on the same server', async () => {
      const d = await start(engine);
      const server = await d.server('server');
      d.hold('first');
      server.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      server.send({ cmd: 'stream', text: 'ask: what is my name?' });
      server.send({ cmd: 'abort', ...d.thread });
      expect(await server.next('abort')).toMatchObject({ aborted: true });
      expect(await d.closed('first')).toMatchObject({ aborted: true });
      await until(() => server.all('done').length === 2, 'both turns to end');
      expect(server.all('done').map(event => event.reply)).toEqual(['', expect.stringMatching(/^name-known:/)]);
      expect(d.events('model-close', 'second').map(call => call.aborted)).toEqual([false]);
    }, 180_000);

    // The saved message is announced like a run, but no run and no lease is behind it.
    it.each(['this', 'another'])(
      'is shown a message saved for %s durable agent without a thread lease call',
      async which => {
        const d = await start(engine);
        const [sender, watcher] = await Promise.all([d.server('sender'), d.server('watcher')]);
        watcher.send({ cmd: 'subscribe' });
        await until(() => watcher.all('sub')[0], 'the watcher to subscribe');
        sender.send({ cmd: 'signal', billing: which === 'another', idle: 'persist', text: 'SIGNAL_T: a note' });
        expect(await sender.next('signal')).toMatchObject({ accepted: { action: 'persist' } });
        await until(() => watcher.all('sub').some(event => event.part === 'data-user-message'), 'the message');
      },
      180_000,
    );

    it('stops a turn without a resource, and none of a resource', async () => {
      const d = await start(engine);
      d.takesThreadLease = true;
      const owner = await d.server('owner');
      const { threadId, resourceId } = d.thread;
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      const cold = await d.server('cold', { NO_WORKERS: '1' });
      cold.send({ cmd: 'abort', threadId });
      expect(await cold.next('abort')).toMatchObject({ aborted: false });
      expect(d.events('model-close', 'first')).toEqual([]);
      d.release('first');
      expect(await owner.next('done')).toMatchObject({ reply: 'noted' });

      d.hold('B');
      owner.send({ cmd: 'stream', text: 'direct: hello', noResource: true });
      const done = owner.next('done');
      await d.opened('B');
      cold.send({ cmd: 'abort', threadId, resourceId });
      expect(await cold.next('abort')).toMatchObject({ aborted: false });
      expect(d.events('model-close', 'B')).toEqual([]);
      cold.send({ cmd: 'abort', threadId });
      expect(await cold.next('abort')).toMatchObject({ aborted: true });
      expect(await d.closed('B')).toMatchObject({ aborted: true });
      expect((await done).reply).toBe('');
    }, 180_000);
  });

  // With `autoResumeSuspendedTools`, a turn parked on a tool's question waits for the user's next message, which the
  // next turn answers the question with (#30190), whichever server takes it and whether the one that asked is still up.
  describe.each(ENGINES)('%s, a turn waiting for the next message to answer its tool', engine => {
    const AUTO = { AUTO_RESUME: '1' };
    const parked = async (followed = false) => {
      const d = await start(engine, AUTO);
      const follower = followed ? await d.server('other', { NO_WORKERS: '1' }) : undefined;
      follower?.send({ cmd: 'subscribe' });
      if (follower) await until(() => follower.all('sub')[0], 'the other server to subscribe');
      const owner = await d.server('owner');
      owner.send({ cmd: 'park', text: 'book: a table' });
      const { runId } = await owner.next('parked');
      const workflows = (await d.store.getStore('workflows'))!;
      await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, 'the turn to park');
      if (follower) await until(() => follower.all('sub').some(e => e.status === 'suspended'), 'the park to be seen');
      return { d, owner, follower, runId: runId as string };
    };
    const answeredOnce = async (d: Awaited<ReturnType<typeof deployment>>) => {
      await until(async () => (await d.storedTexts()).some(text => text.includes('booked')), 'the answer');
      expect(d.events('city-executed').map(event => event.city)).toEqual(['Paris']);
      // One call that answers the question and one that replies.
      expect(d.events('model-open', 'answer')).toHaveLength(2);
      expect((await d.storedTexts()).filter(text => text.includes('answer: Paris'))).toHaveLength(1);
      expect(await d.pendingSignals()).toEqual([]);
    };

    it.each([
      ['sent', 'shut down', 'never saw it'],
      ['queued', 'shut down', 'never saw it'],
      ['sent', 'crashed', 'never saw it'],
      ['sent', 'shut down', 'followed it'],
      ['queued', 'shut down', 'followed it'],
    ])(
      'a message %s after the server that asked %s, from a server that %s, is answered once',
      async (how, end, seen) => {
        const { d, owner, follower } = await parked(seen === 'followed it');
        if (end === 'crashed') await owner.kill();
        else {
          owner.send({ cmd: 'shutdown' });
          await until(() => owner.exited, 'the server to shut down');
        }
        const spare = await d.server('spare');
        const other = follower ?? spare;
        other.send({ cmd: how === 'sent' ? 'signal' : 'queue', text: 'answer: Paris' });
        const sent = await other.next(how === 'sent' ? 'signal' : 'queued');
        expect(sent.error).toBeUndefined();
        await answeredOnce(d);
      },
      180_000,
    );

    it.each([
      ['sent', 'that asked'],
      ['queued', 'that asked'],
      ['sent', 'that never saw it'],
      ['queued', 'that never saw it'],
      ['sent', 'that followed it'],
      ['queued', 'that followed it'],
    ])(
      'a message %s while the server that asked is up, from the server %s, is answered once',
      async (how, from) => {
        const { d, owner, follower } = await parked(from === 'that followed it');
        const sender = from === 'that asked' ? owner : (follower ?? (await d.server('other')));
        sender.send({ cmd: how === 'sent' ? 'signal' : 'queue', text: 'answer: Paris' });
        expect((await sender.next(how === 'sent' ? 'signal' : 'queued')).error).toBeUndefined();
        await answeredOnce(d);
        // By the end of a later turn, a second answer would have been asked for too.
        sender.send({ cmd: 'stream', text: 'direct: hello' });
        await d.closed('B');
        await answeredOnce(d);
      },
      180_000,
    );

    it('a message sent after the question was asked again with auto-resume off waits for that turn', async () => {
      const { d, owner, runId } = await parked();
      owner.send({ cmd: 'answer', runId, city: '', autoResume: false });
      expect((await owner.next('answered')).types).toContain('tool-call-suspended');
      const workflows = (await d.store.getStore('workflows'))!;
      await until(async () => !(await workflows.getRunOwnership({ runId }))?.live, 'the turn to park again');
      await owner.kill();
      const other = await d.server('other');
      other.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
      expect(await other.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      other.send({ cmd: 'answer', runId, city: 'Paris' });
      expect(await other.next('answered')).toMatchObject({ reply: 'booked' });
      expect(d.events('model-open').filter(call => call.signal).length).toBeGreaterThan(0);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });

  // A message stored for the thread's next turn starts a follow-up on the server whose turn ended. Before that follow-up
  // gets the thread, a direct turn from another server can take the thread and, with it, the message.
  describe.each([
    ['default-off', {}],
    ['default-auto', {}],
    ['evented', {}],
    ['evented', { RECOVERY_AUTO: '1' }],
  ] as const)('%s %o, a follow-up of a stored message', (engine, env) => {
    const recovers = engine === 'default-auto' || 'RECOVERY_AUTO' in env;
    const QUESTION = 'queued: and then?';

    /** A turn of `one` ended with `text` stored for the next turn, whose follow-up is about to ask for the thread. */
    const followUpAtTheDoor = async ({
      text = QUESTION,
      how = 'queued',
      memoryIs = 'an instance',
      oneEnv = {},
      twoEnv = {},
      watched = false,
    }: {
      text?: string;
      how?: string;
      memoryIs?: string;
      oneEnv?: Record<string, string>;
      twoEnv?: Record<string, string>;
      watched?: boolean;
    } = {}) => {
      const d = await start(engine, { ...env, ...MEMORY[memoryIs] });
      const [one, two] = await Promise.all([d.server('one', { HOLD_ADMIT: '1', ...oneEnv }), d.server('two', twoEnv)]);
      if (watched) {
        for (const server of [one, two]) {
          server.send({ cmd: 'subscribe' });
          await until(() => server.all('sub')[0], `${server.label} to follow the thread`);
        }
      }
      d.hold('first');
      one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      d.hold('admit');
      let id: string | undefined;
      if (how === 'queued') {
        two.send({ cmd: 'queue', text });
        const queued = await two.next('queued');
        expect(queued).toMatchObject({ accepted: { action: 'deliver' } });
        id = queued.id;
        d.release('first');
      } else {
        // The turn took its last signals, and its close is on its way to the database.
        d.hold('close');
        d.release('first');
        await until(() => d.events('close-held')[0], "the first turn's close");
        one.send({ cmd: 'signal', text });
        expect(await one.next('signal')).toMatchObject({ accepted: { action: 'deliver' } });
        d.release('close');
      }
      const { runId } = await until(() => one.all('admitting')[0], 'the follow-up to ask for the thread');
      return { d, one, two, id, runId: runId as string };
    };
    type Door = Awaited<ReturnType<typeof followUpAtTheDoor>>;

    /** The follow-up is over: dropped, or, as before the fix, it made its own request. */
    const dropped = ({ d, runId }: Door, who = 'Q') =>
      until(
        () => d.events('input-gone').some(event => event.runId === runId) || d.events('model-open', who).length > 1,
        'the follow-up to be dropped',
        120_000,
      );
    /** A later turn runs, so nothing holds the thread, and every message was answered and stored once. */
    const threadGoesOn = async ({ d, two }: Pick<Door, 'd' | 'two'>) => {
      two.send({ cmd: 'stream', text: 'look: a later turn' });
      expect((await two.next('done', 90_000)).error).toBeUndefined();
      expect(await d.pendingSignals()).toEqual([]);
    };
    const storedOnce = async (d: Door['d'], text: string) =>
      expect((await d.storedTexts()).filter(stored => stored.includes(text))).toHaveLength(1);

    it.each([
      ['queued', 'an instance'],
      ['sent', 'an instance'],
      ['queued', 'a function'],
      ['sent', 'a function'],
    ])(
      'a message %s for the next turn is answered once when another turn takes it first (memory is %s)',
      async (how, memoryIs) => {
        const door = await followUpAtTheDoor({ how, memoryIs });
        const { d, two } = door;
        two.send({ cmd: 'stream', text: 'direct: hello' });
        expect(await two.next('done')).toMatchObject({ reply: 'queued answered' });
        d.release('admit');
        await dropped(door);
        await threadGoesOn(door);
        expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'L']);
        await storedOnce(d, QUESTION);
        await storedOnce(d, 'queued answered');
      },
      180_000,
    );

    it('a message is answered once when its follow-up gets the thread before the other turn', async () => {
      const door = await followUpAtTheDoor();
      const { d, two } = door;
      d.hold('Q');
      d.release('admit');
      await d.opened('Q');
      two.send({ cmd: 'stream', text: 'direct: hello' });
      await until(() => two.all('admission-refused')[0], 'the direct turn to wait');
      d.release('Q');
      expect(await two.next('done')).toMatchObject({ reply: 'B aPaid=false' });
      await threadGoesOn(door);
      expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'B', 'L']);
      expect(d.events('input-gone')).toEqual([]);
      await storedOnce(d, QUESTION);
    }, 180_000);

    it('a message is answered once when a direct turn was already waiting for the thread', async () => {
      const d = await start(engine, env);
      const [one, two] = await Promise.all([d.server('one'), d.server('two')]);
      d.hold('first');
      one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      two.send({ cmd: 'queue', text: QUESTION });
      await two.next('queued');
      two.send({ cmd: 'stream', text: 'direct: hello' });
      expect(await d.waitedOrWent('B')).toBe('waited');
      const done = two.next('done');
      d.release('first');
      expect((await done).error).toBeUndefined();
      await d.closed('Q');
      await threadGoesOn({ d, two });
      expect(d.events('model-open', 'Q')).toHaveLength(1);
      await storedOnce(d, QUESTION);
    }, 180_000);

    // What waits behind the dropped follow-up: queued on its server, sent to it there while it waits, or queued from
    // another server while the turn that took the message runs, so stored.
    it.each([
      ['queued on its server', 'one', 'queue'],
      ['sent on its server', 'one', 'signal'],
      ['queued from the server of the other turn', 'two', 'queue'],
    ] as const)(
      'a message %s behind a dropped follow-up is answered once',
      async (_, sender, cmd) => {
        const door = await followUpAtTheDoor();
        const { d, two } = door;
        d.hold('Q');
        two.send({ cmd: 'stream', text: 'direct: hello' });
        await d.opened('Q');
        const from = door[sender];
        from.send({ cmd, text: 'ask: what is my name?' });
        const answer = await from.next(cmd === 'queue' ? 'queued' : 'signal');
        expect(answer).toMatchObject({ accepted: { action: 'deliver' } });
        d.release('admit');
        await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
        d.release('Q');
        await dropped(door);
        await until(
          async () => (await d.storedTexts()).some(text => text.includes('name-known:true')),
          'the answer to the message behind it',
        );
        await threadGoesOn(door);
        expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'second', 'L']);
        await storedOnce(d, 'ask: what is my name?');
        await storedOnce(d, QUESTION);
      },
      180_000,
    );

    // The other turn took the message and waits for an approval. The follow-up neither takes the thread from it nor
    // starts a turn with what was sent to it since.
    it('a dropped follow-up leaves a turn waiting for an approval, and the message sent to that turn, alone', async () => {
      const door = await followUpAtTheDoor({ text: 'a note for the next turn' });
      const { d, one, two } = door;
      two.send({ cmd: 'park', text: 'pay: the invoice' });
      const { runId } = await two.next('parked');
      two.send({ cmd: 'signal', text: 'TRANSIENT_S: a note for the approval' });
      expect(await two.next('signal')).toMatchObject({ accepted: { action: 'deliver', runId } });
      d.release('admit');
      await dropped(door, 'other');
      // The follow-up is reported dropped before its server has cleaned up behind it.
      await until(async () => (await d.memoryFence(runId)).retired, 'the fence to be retired', 5_000);
      two.send({ cmd: 'approve', runId });
      expect(await two.next('approved')).toMatchObject({ reply: 'A paid' });
      await threadGoesOn({ d, two: one });
      const calls = d.events('model-open');
      expect(calls.map(call => call.who)).toEqual(['first', 'A-ask', 'A-resumed', 'L']);
      expect(calls.map(call => call.transient)).toEqual([false, false, true, true]);
      expect(d.events('admitted-past')).toEqual([]);
      await storedOnce(d, 'a note for the next turn');
      await storedOnce(d, 'a note for the approval');
    }, 180_000);

    it('clients on both servers see nothing of a dropped follow-up', async () => {
      // A server that follows the thread keeps a message queued on it itself, so the message is a sent one.
      const door = await followUpAtTheDoor({ how: 'sent', watched: true });
      const { d, one, two, runId } = door;
      d.hold('Q');
      two.send({ cmd: 'stream', text: 'direct: hello' });
      const { runId: directRunId } = await two.next('started');
      await d.opened('Q');
      d.release('admit');
      await until(() => one.all('admission-refused')[0], 'the follow-up to wait');
      for (const server of [one, two]) {
        server.send({ cmd: 'history' });
        expect(await server.next('history')).toMatchObject({ activeRunId: directRunId });
      }
      d.release('Q');
      await dropped(door);
      await threadGoesOn(door);
      for (const server of [one, two]) {
        const last = server === two ? two.all('done').at(-1)!.runId : undefined;
        await until(
          () => server.all('sub').some(part => part.part === 'text-delta' && part.text === 'looked'),
          `${server.label} to see the later turn`,
        );
        const parts = server.all('sub');
        expect(parts.filter(part => part.runId === runId)).toEqual([]);
        expect(parts.filter(part => part.part === 'error' || part.status === 'failed')).toEqual([]);
        expect(parts.filter(part => part.part === 'start')).toHaveLength(3);
        if (last) expect(parts.some(part => part.runId === last)).toBe(true);
        await until(async () => {
          const shown = server.next('history');
          server.send({ cmd: 'history' });
          return (await shown).activeRunId === null;
        }, `${server.label} to show no running turn`);
      }
    }, 180_000);

    // The other turn took the message, and the server that made its model call dies before answering. That server is
    // the one that started the turn: on evented the follow-up's server runs no steps.
    it('a message another turn took and left unanswered when its server died is answered once', async () => {
      const door = await followUpAtTheDoor(engine === 'evented' ? { oneEnv: { NO_WORKERS: '1' } } : {});
      const { d, two, runId } = door;
      d.hold('Q');
      two.send({ cmd: 'stream', text: 'direct: hello' });
      expect((await d.opened('Q')).server).toBe('two');
      d.release('admit');
      await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
      await two.kill();
      d.release('Q');
      const three = await d.server('three');
      await until(
        async () => (await d.storedTexts()).some(text => text.includes('queued answered')),
        'the answer to the message',
        120_000,
      );
      if (recovers) await until(() => d.events('input-gone')[0], 'the follow-up to be dropped');
      await threadGoesOn({ d, two: three });
      const answered = d.events('model-close', 'Q').filter(call => !call.aborted);
      expect(answered).toHaveLength(1);
      expect(d.events('input-gone').map(event => event.runId)).toEqual(recovers ? [runId] : []);
      await storedOnce(d, QUESTION);
    }, 240_000);

    it.each(['one', 'two'] as const)(
      'a message cancelled on server %s while its follow-up waits for the thread is not answered',
      async canceller => {
        const door = await followUpAtTheDoor();
        const { d, two, id } = door;
        // The other turn got the thread and has not taken the thread's messages yet.
        d.hold('claim');
        two.send({ cmd: 'stream', text: 'direct: hello' });
        await until(() => d.events('claim-held')[0], 'the direct turn to get the thread');
        d.release('admit');
        await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
        door[canceller].send({ cmd: 'cancel', ids: [id] });
        expect(await door[canceller].next('cancelled')).toMatchObject({ ids: [id] });
        d.release('claim');
        expect(await two.next('done')).toMatchObject({ reply: 'B aPaid=false' });
        await until(() => d.events('input-gone')[0], 'the follow-up to be dropped');
        await threadGoesOn(door);
        expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'B', 'L']);
        expect((await d.storedTexts()).filter(text => text.includes(QUESTION))).toEqual([]);
      },
      180_000,
    );

    it('a follow-up is shown its message once, also after an approval from another server', async () => {
      const { d, one, two, runId } = await followUpAtTheDoor({ text: 'pay: the invoice' });
      d.release('admit');
      await d.closed('A-ask');
      const workflows = (await d.store.getStore('workflows'))!;
      await until(
        async () =>
          (await workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId }))?.status ===
          'suspended',
        'the follow-up to wait for the approval',
      );
      two.send({ cmd: 'approve', runId });
      expect(await two.next('approved')).toMatchObject({ reply: 'A paid' });
      await threadGoesOn({ d, two: one });
      const calls = d.events('model-open').filter(call => call.who.startsWith('A-'));
      expect(calls.map(call => call.who)).toEqual(['A-ask', 'A-resumed']);
      expect(calls.map(call => call.asked.filter((text: string) => text.includes('the invoice')).length)).toEqual([
        1, 1,
      ]);
      await storedOnce(d, 'the invoice');
    }, 180_000);

    it('a follow-up whose server died mid-reply has its message shown once to the call that answers it', async () => {
      // Only the follow-up's server runs steps, so on evented no other worker keeps its run alive.
      const { d, one, runId } = await followUpAtTheDoor({ twoEnv: { NO_WORKERS: '1' } });
      d.hold('Q');
      d.release('admit');
      expect((await d.opened('Q')).server).toBe('one');
      await one.kill();
      d.release('Q');
      const next = await d.server('three');
      next.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect((await next.next('done', 120_000)).error).toBeUndefined();
      const answering = d.events('model-open').filter(call => call.asked.some((t: string) => t.includes(QUESTION)));
      expect(answering.length).toBeGreaterThan(1);
      for (const call of answering) {
        expect(call.asked.filter((text: string) => text.includes(QUESTION))).toHaveLength(1);
      }
      expect(d.events('model-open', 'Q').filter(call => call.server !== 'one')).toHaveLength(recovers ? 1 : 0);
      expect(d.events('admitted-past').map(event => event.holder)).toEqual(recovers ? [] : [runId]);
      expect(await d.pendingSignals()).toEqual([]);
      await storedOnce(d, QUESTION);
    }, 240_000);
  });

  describe.each([
    ['default-off', {}],
    ['default-auto', {}],
    ['evented', {}],
    ['evented', { RECOVERY_AUTO: '1' }],
  ] as const)('%s %o', (engine, env) => {
    const recovers = engine === 'default-auto' || 'RECOVERY_AUTO' in env;
    /** `support`'s server dies while a model call of its turn is open; `billing` then gets a turn on `survivor`. */
    const billingAfterDeath = async (
      survivorEnv: Record<string, string> = {},
      deploymentEnv?: Record<string, string>,
    ) => {
      const d = await start(engine, deploymentEnv);
      const owner = await d.server('owner', env);
      let runId: string;
      if (engine === 'default-off') {
        // Without recovery the default engine saves a turn as running only once an approval resumed it (#27619).
        owner.send({ cmd: 'park', text: 'pay: the invoice' });
        ({ runId } = await owner.next('parked'));
        d.hold('A-resumed');
        owner.send({ cmd: 'approve', runId });
        await d.opened('A-resumed');
      } else {
        d.hold('first');
        owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
        ({ runId } = await owner.next('started'));
        await d.opened('first');
      }
      await owner.kill();
      d.release('first');
      const survivor = await d.server('survivor', { ...env, ...survivorEnv });
      survivor.send({ cmd: 'stream', agent: 'billing', text: 'ask: what is my name?' });
      const done = await survivor.next('done', 90_000);
      return { d, runId, done };
    };

    // A memory function needs the context of a request to its own agent, which the dead turn stored: the turn that
    // recovers it was sent to the other agent.
    it.each(['an instance', 'a function'])(
      "after a server dies during one agent's turn, another agent's turn on the thread runs, after that turn where recovery is on (memory is %s)",
      async memoryIs => {
        const { d, runId, done } = await billingAfterDeath({}, MEMORY[memoryIs]);
        expect(done.error).toBeUndefined();
        expect(done.runId).not.toBe(runId);
        expect(done.reply).toMatch(/^name-known:/);
        const asked = d.events('model-open', 'second');
        expect(asked.map(call => call.noted)).toEqual([recovers]);
        expect(d.events('model-open', 'first').filter(call => call.server === 'survivor')).toHaveLength(
          recovers ? 1 : 0,
        );
        expect(d.events('admitted-past').map(event => event.holder)).toEqual(recovers ? [] : [runId]);
        expect(d.events('pay-executed')).toHaveLength(engine === 'default-off' ? 1 : 0);
        expect(await (await d.store.getStore('memory'))!.getSignalRun({ threadId: d.thread.threadId })).toBeNull();
      },
      180_000,
    );

    if (!recovers) return;

    it("another agent's turn takes the thread over when the dead turn's agent is not registered on its server", async () => {
      const { d, runId, done } = await billingAfterDeath({ ONLY_BILLING: '1' });
      expect(done.error).toBeUndefined();
      expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
    }, 180_000);

    it('a turn waits and recovers the dead turn again when its first recovery met a storage outage', async () => {
      const { d, done } = await billingAfterDeath({ RECOVERY_CLAIM_ERROR: 'ECONNRESET' });
      expect(d.events('recovery-claim-failed')).toHaveLength(1);
      expect(done.error).toBeUndefined();
      expect(d.events('model-open', 'second').map(call => call.noted)).toEqual([true]);
      expect(d.events('admitted-past')).toEqual([]);
    }, 180_000);

    it('a turn takes the thread over when the dead turn cannot be recovered', async () => {
      const { d, runId, done } = await billingAfterDeath({ RECOVERY_CLAIM_ERROR: 'broken' });
      expect(d.events('recovery-claim-failed')).toHaveLength(1);
      expect(done.error).toBeUndefined();
      expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
    }, 180_000);
  });
});
