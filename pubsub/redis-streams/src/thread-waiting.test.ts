/**
 * Waiting for a busy thread across servers (COR-1713). A turn that arrives while another server runs one on the same
 * thread waits for it and then reads its history; it runs as soon as the thread is free, never beside the other turn.
 * Each server is its own process; see `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TTL,
  startDeployment,
  TWO_ENGINES,
  until,
  WITH_PLAIN,
} from '../test-fixtures/thread-admission.servers';
import type { Server } from '../test-fixtures/thread-admission.servers';

describe.concurrent.each(WITH_PLAIN)('%s: turns on several servers', engine => {
  // #30069: turns started on three servers at once. One runs; the others wait, and the one that lost to the second
  // waits for that one in turn instead of failing.
  it('three turns started on three servers run one after another, each reading the one before it', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [a, b, c] = await d.servers('a', 'b', 'c');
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
    await until(() => d.events('model-open', 'second')[0] ?? d.events('model-open', 'Q')[0], 'a later turn to run');
    await until(() => d.events('admission-refused').length > refusedBeforeEnd, 'the other turn to find the winner');
    d.release('second');
    d.release('Q');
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
    const replyOf: Record<string, string> = { first: 'noted', second: 'name-known:true', Q: 'queued answered' };
    expect(calls[1]!.replies).toEqual([replyOf[calls[0]!.who]]);
    expect(calls[2]!.replies).toEqual([replyOf[calls[0]!.who], replyOf[calls[1]!.who]]);
    for (const text of ['name: my name is Arthur', 'ask: what is my name?', 'queued: and now?']) {
      expect(await d.storedCount(text, 'user')).toBe(1);
    }
    expect(await d.pendingSignals()).toEqual([]);
  }, 240_000);

  // Memory given as a function of the request (one database per tenant): each server resolves it with its own
  // request's context, and it throws without one.
  it('a turn started while another server runs one waits for it and reads its history (memory is a function)', async ctx => {
    const d = await startDeployment(ctx, engine, { FUNCTION_MEMORY: '1' });
    const [a, b] = await d.servers('a', 'b');
    d.hold('first');
    a.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    b.send({ cmd: 'stream', text: 'ask: what is my name?' });

    expect(await d.waitedOrWent('second')).toBe('waited');
    const done = [a.next('done'), b.next('done')];
    d.release('first');
    const [first, second] = await Promise.all(done);
    expect(first).toMatchObject({ reply: 'noted' });
    expect(second).toMatchObject({ reply: 'name-known:true' });
    const firstClose = (await d.closed('first')).at;
    expect(d.events('model-open', 'second').map(call => call.at > firstClose)).toEqual([true]);
  }, 180_000);

  // A server that follows the thread hears its past turns again when a turn of its starts to wait. It reads the
  // thread's holder a few times for them, not once per past event.
  it.skipIf(engine === 'plain')(
    'a turn that waits on a thread with many past turns reads its holder a few times, and runs when the thread is free',
    async ctx => {
      const d = await startDeployment(ctx, engine);
      const owner = await d.server('owner');
      const waiter = await d.server('waiter', { REPORT_HOLDER_READS: '1' });
      waiter.send({ cmd: 'subscribe' });
      await until(() => waiter.all('sub')[0], 'the client to follow the thread');
      for (let turn = 0; turn < 10; turn++) {
        expect((await owner.ask({ cmd: 'stream', text: 'direct: hello' }, 'done')).error).toBeUndefined();
      }
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      const { runId } = owner.all('started').at(-1)!;
      await until(() => waiter.all('sub').some(event => event.runId === runId), 'the client to see the turn');

      const before = waiter.all('holder-read').length;
      const done = waiter.next('done');
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      // The waiter follows the thread, so it waits in its own runtime and reads the holder there; the replay of past
      // events goes on meanwhile and is counted until the turn ends.
      await until(() => waiter.all('holder-read').length > before, 'the turn to wait');
      expect(d.events('model-open', 'second')).toEqual([]);
      d.release('first');
      expect(await done).toMatchObject({ reply: 'name-known:true' });
      const reads = waiter.all('holder-read').length - before;
      expect(reads).toBeGreaterThan(0);
      expect(reads).toBeLessThanOrEqual(6);
    },
    180_000,
  );

  // Mastra without `storage` keeps run claims in each server's own memory. A turn must not take the thread from a run
  // whose claim it can't see, so durable agents stay on the lease. That lets turns overlap on the default engine, as
  // before threads were held in storage. Plain agents know only the turns of their own server then.
  it('with only memory in Postgres, a turn on another server does not cost the running turn its answer', async ctx => {
    const d = await startDeployment(ctx, engine, { WORKFLOWS_IN_MEMORY: '1' });
    d.takesThreadLease = engine !== 'plain';
    const [a, b] = await d.servers('a', 'b');
    d.hold('first');
    a.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    b.send({ cmd: 'stream', text: 'ask: what is my name?' });
    await until(() => d.events('model-open', 'second')[0] ?? b.all('done')[0], 'the other turn to run or be refused');

    const done = a.next('done');
    d.release('first');
    const first = await done;
    expect(first.error).toBeUndefined();
    expect(first).toMatchObject({ reply: 'noted' });
    expect(await d.storedCount('noted', 'assistant')).toBe(1);
    expect(d.events('admitted-past')).toEqual([]);
    expect(d.events('thread-lease').length > 0).toBe(d.takesThreadLease);
  }, 180_000);
});

// The end of the turn it waits for wakes a waiting turn. These run at the lease TTL production uses, whose recheck of the
// holder's claim comes 15 s after the wait began: a wait that missed the end would show as a 15 s stall.
describe.concurrent.each(TWO_ENGINES)('%s: a waiting turn runs as soon as the thread is free', engine => {
  // The end of a stopped or failed turn is announced on its own path, not by the turn's last step. On evented the
  // waiting turn's server runs no steps, so it learns of the end only from the other server.
  it.for(['is stopped', 'fails'])(
    'when the turn it waits for %s',
    async (how, ctx) => {
      const d = await startDeployment(ctx, engine);
      const owner = await d.server('owner', { ...DEFAULT_TTL, ...(how === 'fails' ? { FAIL_REPLY_SAVE: '1' } : {}) });
      const waiter = await d.server('waiter', { ...DEFAULT_TTL, ...(engine === 'evented' ? { NO_WORKERS: '1' } : {}) });
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect(await d.waitedOrWent('second')).toBe('waited');
      const [ended, answered] = [owner.next('done'), waiter.next('done')];
      if (how === 'fails') d.release('first');
      else owner.send({ cmd: 'abort', ...d.thread });

      const done = await answered;
      expect(done.error).toBeUndefined();
      expect((await d.opened('second')).at - (await ended).at).toBeLessThan(5_000);
    },
    180_000,
  );

  // Both turns find a parked turn. The loser reads it while the winner is taking it over, so the run it waits for never
  // ends: only the winner's own start and end can wake it.
  it('of two turns that find the same parked holder, the one that lost runs as soon as the winner ends', async ctx => {
    const d = await startDeployment(ctx, engine, DEFAULT_TTL);
    const [owner, b, c] = await d.servers('owner', 'b', 'c');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    await d.claimLapsed(runId, 'the parked turn to settle');

    d.hold('admit-past');
    b.send({ cmd: 'stream', text: 'ask: what is my name?' });
    await until(() => b.all('admitting-past')[0], 'the winner to take the parked turn over');
    c.send({ cmd: 'stream', text: 'queued: and now?' });
    await until(() => c.all('admission-refused')[0], 'the loser to be refused');
    const done = [b.next('done'), c.next('done')];
    d.release('admit-past');
    const [second, third] = await Promise.all(done);

    expect([second.error, third.error]).toEqual([undefined, undefined]);
    const [winnerClose, loserOpen] = [await d.closed('second'), await d.opened('Q')];
    expect(loserOpen.replies).toContain(second.reply);
    expect(loserOpen.at).toBeGreaterThan(winnerClose.at);
    // From the end of the turn, not of its model call: the turn still has its last steps to run after that.
    expect(loserOpen.at - second.at).toBeLessThan(5_000);
  }, 180_000);
});

// A turn can fail between getting its thread and starting: its history can't be read, an input processor throws.
describe.concurrent.each(WITH_PLAIN)('%s: a turn that fails before it starts', engine => {
  it('gives the thread to a turn waiting on another server at once, and clients never hear of it', async ctx => {
    const d = await startDeployment(ctx, engine, { HOLD_PREPARE: '1', ...DEFAULT_TTL });
    const [failing, waiter] = await d.servers('failing', 'waiter');
    waiter.send({ cmd: 'subscribe' });
    await until(() => waiter.all('sub')[0], 'the client to follow the thread');
    d.hold('prepare');
    failing.send({ cmd: 'stream', text: 'direct: hello' });
    await until(() => failing.all('preparing')[0], 'the turn to get the thread');
    const failed = failing.next('done');
    const done = waiter.next('done');
    waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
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

  it.for(['answered by the next turn', 'cancelled'])(
    'leaves the stored message it was for waiting, to be %s once',
    async (then, ctx) => {
      const d = await startDeployment(ctx, engine, { HOLD_PREPARE: '1' });
      const [one, two] = await d.servers('one', 'two');
      d.hold('first');
      one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      const { id } = await two.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued');
      d.hold('prepare');
      d.release('first');
      await until(() => d.events('preparing')[0], 'the follow-up to get the thread');
      d.release('prepare');

      await until(async () => (await d.pendingSignals()).length === 1, 'the message to wait again', 20_000);
      expect(await d.threadRun()).toBeNull();
      if (then === 'cancelled') {
        expect(await one.ask({ cmd: 'cancel', ids: [id] }, 'cancelled')).toMatchObject({ ids: [id] });
      }
      expect((await two.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).error).toBeUndefined();
      // That turn's end starts the message's own.
      if (then !== 'cancelled') {
        await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the message');
      }
      expect(d.events('model-open', 'Q')).toHaveLength(then === 'cancelled' ? 0 : 1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );
});

describe.concurrent('evented: a turn started by a tool of the turn that holds the thread', () => {
  // The turn's steps run on a server that did not start it, so its tool starts the inner turn there. Waiting for the
  // holder would never end, so the inner turn is refused at once, however the tool starts it.
  it.for(['awaited', 'timer', 'detached'])(
    'is refused at once as nested (%s)',
    async (how, ctx) => {
      const d = await startDeployment(ctx, 'evented');
      const reader = await d.server('reader', { NO_WORKERS: '1' });
      const worker = await d.server('worker', { NEST_START: how });
      const nested = worker.next('nested', 60_000);
      const done = reader.next('done', 60_000);
      reader.send({ cmd: 'stream', text: 'nest: start a turn from the tool' });
      expect(await nested).toMatchObject({ name: 'AgentThreadLeaseConflictError' });
      expect((await nested).ms).toBeLessThan(2_000);
      expect(await done).toMatchObject({ reply: 'nest done' });
      expect(d.events('model-open', 'inner')).toEqual([]);
    },
    180_000,
  );
});
