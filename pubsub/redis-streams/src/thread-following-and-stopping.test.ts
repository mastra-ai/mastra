/**
 * Following and stopping a thread from another server (COR-1713). A client on any server reads the running turn as it
 * comes and is shown it as the thread's turn; a stop sent on any server stops the running reply, not a turn waiting
 * behind it. A read-only turn neither holds the thread nor waits for it. Each server is its own process; see
 * `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import { MEMORY, startDeployment, TWO_ENGINES, until, WITH_PLAIN } from '../test-fixtures/thread-admission.servers';
import type { Server } from '../test-fixtures/thread-admission.servers';

const textOf = (server: Server, runId: string) =>
  server
    .all('sub')
    .filter(event => event.runId === runId && event.part === 'text-delta')
    .map(event => event.text);

describe.concurrent.each(WITH_PLAIN)('%s: a server that never saw the running turn', engine => {
  // A replica that never ran or watched the thread is shown the turn, sends it a message and stops it through the
  // abort route, which refuses another resource's thread. Memory given as a function of the request (one database per
  // tenant) is resolved there with that request's own context.
  it.for(['an instance', 'a function'])(
    'is shown the turn, sends it a message and stops it for its own resource only, and the next turn runs (memory is %s)',
    async (memoryIs, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY[memoryIs]);
      const owner = await d.server('owner');
      d.hold('first');
      const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
      const ownerDone = owner.next('done');
      await d.opened('first');
      // Started only now, so no step of the turn can have run in it.
      const { server: cold, abortRoute } = await d.httpServer('cold');
      expect(await cold.ask({ cmd: 'history' }, 'history')).toMatchObject({ activeRunId: runId });
      // The message cuts the held call short; the call that takes it is held in turn, for the stop to land in.
      d.hold('first');
      const sent = await cold.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
      expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
      await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');

      // The route refuses another resource's thread before the agent runs; the agent method it calls, given the same
      // target, finds no run of that resource.
      const wrong = { resourceId: `not-${d.thread.resourceId}`, threadId: d.thread.threadId };
      const closes = d.events('model-close', 'first').length;
      expect((await abortRoute(wrong)).status).toBe(403);
      expect(await cold.ask({ cmd: 'abort', ...wrong }, 'abort')).toMatchObject({ aborted: false });
      expect(d.events('model-close', 'first')).toHaveLength(closes);

      expect(await abortRoute(d.thread)).toEqual({ status: 200, body: { aborted: true } });
      await until(() => d.events('model-close', 'first').length > closes, 'the stopped call to end');
      expect(d.events('model-close', 'first').at(-1)).toMatchObject({ aborted: true });
      expect((await ownerDone).reply).toBe('');
      expect(cold.all('admission-refused')).toEqual([]);

      const next = await cold.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done');
      expect(next.error).toBeUndefined();
      expect(next.reply).toMatch(/^name-known:/);
    },
    180_000,
  );

  // Who runs the thread is read from the thread's signal run, not the thread lease.
  it('a client subscribed there follows the turn to its end, and its history names the run only while it runs', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    const watcher = await d.server('watcher');
    expect(await watcher.ask({ cmd: 'subscribe' }, 'sub')).toMatchObject({
      part: 'thread-history',
      activeRunId: runId,
    });
    const done = owner.next('done');
    d.release('first');

    expect(await done).toMatchObject({ runId, reply: 'noted' });
    const ends = () =>
      watcher
        .all('sub')
        .filter(
          event => event.runId === runId && ['finish', 'error', 'abort', 'thread-run-status'].includes(event.part),
        );
    await until(() => ends().some(event => event.part === 'thread-run-status'), 'the watcher to see the end');
    expect(textOf(watcher, runId)).toEqual(['noted']);
    expect(ends().map(event => [event.part, event.status])).toEqual([
      ['finish', undefined],
      ['thread-run-status', 'success'],
    ]);
    expect(await watcher.ask({ cmd: 'history' }, 'history')).toMatchObject({ activeRunId: null });
  }, 180_000);
});

// R14, R17: how a run holds its thread depends on the run, not on the agent the client subscribed through. A durable
// agent's call without a resource takes the thread lease.
describe.concurrent.each(TWO_ENGINES)('%s: a client on another server', engine => {
  it.for([
    ['a call without a resource', { noResource: true }, { noResource: true }],
    ["a plain agent's turn, seen through a durable agent", { agent: 'plain' }, {}],
    ["a durable agent's turn, seen through a plain agent", {}, { agent: 'plain' }],
  ] as Array<[string, Record<string, unknown>, Record<string, unknown>]>)(
    'reads the parts of %s as they come, and is shown it as the running turn',
    async ([, turn, client], ctx) => {
      const d = await startDeployment(ctx, engine);
      d.takesThreadLease = 'noResource' in turn;
      const [owner, watcher] = await Promise.all([d.server('owner'), d.server('watcher', { NO_WORKERS: '1' })]);
      await watcher.ask({ cmd: 'subscribe', ...client }, 'sub');
      const { runId } = await owner.ask({ cmd: 'stream', text: 'live: tell me', ...turn }, 'started');
      const done = owner.next('done');

      await until(() => textOf(watcher, runId).length > 0, 'the first part', 15_000);
      // Started only now, so it never saw the run.
      const late = await d.server('late', { NO_WORKERS: '1' });
      for (const server of [watcher, late]) {
        expect(await server.ask({ cmd: 'history', ...client }, 'history')).toMatchObject({ activeRunId: runId });
      }
      expect(owner.all('done')).toEqual([]);
      d.release('live');
      expect(await done).toMatchObject({ reply: 'one two' });
      await until(
        () => watcher.all('sub').some(event => event.runId === runId && event.status === 'success'),
        'the watcher to see the end',
      );
      expect(textOf(watcher, runId)).toEqual(['one', ' two']);
      expect(await watcher.ask({ cmd: 'history', ...client }, 'history')).toMatchObject({ activeRunId: null });
    },
    180_000,
  );

  // The saved message is announced like a run, but no run and no lease is behind it.
  it('is shown a message saved for another durable agent without a thread lease call', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [sender, watcher] = await d.servers('sender', 'watcher');
    await watcher.ask({ cmd: 'subscribe' }, 'sub');
    const sent = await sender.ask(
      { cmd: 'signal', billing: true, idle: 'persist', text: 'SIGNAL_T: a note' },
      'signal',
    );
    expect(sent).toMatchObject({ accepted: { action: 'persist' } });
    await until(() => watcher.all('sub').some(event => event.part === 'data-user-message'), 'the message');
  }, 180_000);

  // The user stops the reply that runs, whichever server is asked; the turn waiting behind it then runs.
  it.for([
    ['where the other turn waits', 'waiter'],
    ['that saw neither', 'cold'],
  ])(
    'stops the running reply and not the turn waiting behind it, asked on the server %s',
    async ([, asked], ctx) => {
      const d = await startDeployment(ctx, engine);
      const [owner, waiter] = await d.servers('owner', 'waiter');
      d.hold('first');
      const running = owner.next('done');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      const waited = waiter.next('done');
      waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
      expect(await d.waitedOrWent('second')).toBe('waited');
      const server = asked === 'waiter' ? waiter : await d.server('cold', { NO_WORKERS: '1' });
      expect(await server.ask({ cmd: 'abort', ...d.thread }, 'abort')).toMatchObject({ aborted: true });

      expect(await d.closed('first')).toMatchObject({ aborted: true });
      expect((await running).reply).toBe('');
      const second = await waited;
      expect(second.error).toBeUndefined();
      expect(second.reply).toMatch(/^name-known:/);
      expect(d.events('model-close', 'second').map(call => call.aborted)).toEqual([false]);
    },
    180_000,
  );

  // The other turn asked for the thread and has not heard yet that it is taken. It used to be stopped in place of the
  // running reply, while the user was told that the reply had stopped.
  it('stops the running reply and not a turn that is just asking for the thread', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, waiter] = await d.servers('owner', 'waiter');
    d.hold('first');
    const running = owner.next('done');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    d.hold('refusal');
    const waited = waiter.next('done');
    waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
    await until(() => waiter.all('refusal-held')[0], 'the other turn to be refused');
    expect(await waiter.ask({ cmd: 'abort', ...d.thread }, 'abort')).toMatchObject({ aborted: true });

    expect(await d.closed('first')).toMatchObject({ aborted: true });
    expect((await running).reply).toBe('');
    d.release('refusal');
    const second = await waited;
    expect(second.error).toBeUndefined();
    expect(second.reply).toMatch(/^name-known:/);
  }, 180_000);

  // With no other run on the thread, that turn is the reply the user means.
  it('stops a turn that is asking for a free thread', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner', { HOLD_ADMIT: '1' });
    d.hold('admit');
    const done = owner.next('done');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await until(() => owner.all('admitting')[0], 'the turn to ask for the thread');
    expect(await owner.ask({ cmd: 'abort', ...d.thread }, 'abort')).toMatchObject({ aborted: true });
    d.release('admit');
    await done;
    expect((await owner.ask({ cmd: 'stream', text: 'look: a later turn' }, 'done')).error).toBeUndefined();
    expect(d.events('model-close', 'first').filter(call => !call.aborted)).toEqual([]);
  }, 180_000);

  // R18: a stop without a resource finds a turn without one, and only that.
  it('stops a turn without a resource, and none of a resource', async ctx => {
    const d = await startDeployment(ctx, engine);
    d.takesThreadLease = true;
    const owner = await d.server('owner');
    const { threadId, resourceId } = d.thread;
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const cold = await d.server('cold', { NO_WORKERS: '1' });
    expect(await cold.ask({ cmd: 'abort', threadId }, 'abort')).toMatchObject({ aborted: false });
    expect(d.events('model-close', 'first')).toEqual([]);
    const first = owner.next('done');
    d.release('first');
    expect(await first).toMatchObject({ reply: 'noted' });

    d.hold('B');
    const done = owner.next('done');
    owner.send({ cmd: 'stream', text: 'direct: hello', noResource: true });
    await d.opened('B');
    expect(await cold.ask({ cmd: 'abort', threadId, resourceId }, 'abort')).toMatchObject({ aborted: false });
    expect(d.events('model-close', 'B')).toEqual([]);
    expect(await cold.ask({ cmd: 'abort', threadId }, 'abort')).toMatchObject({ aborted: true });
    expect(await d.closed('B')).toMatchObject({ aborted: true });
    expect((await done).reply).toBe('');
  }, 180_000);
});

describe.concurrent('plain: a stop asked on another server', () => {
  it('stops the running reply and not the turn waiting behind it', async ctx => {
    const d = await startDeployment(ctx, 'plain');
    const [owner, waiter, cold] = await d.servers('owner', 'waiter', 'cold');
    d.hold('first');
    const running = owner.next('done');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const waited = waiter.next('done');
    waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
    expect(await d.waitedOrWent('second')).toBe('waited');

    expect(await cold.ask({ cmd: 'abort', ...d.thread }, 'abort')).toMatchObject({ aborted: true });

    expect(await d.closed('first')).toMatchObject({ aborted: true });
    expect((await running).reply).toBe('');
    expect((await waited).error).toBeUndefined();
    expect(d.events('model-close', 'second').map(call => call.aborted)).toEqual([false]);
  }, 180_000);

  // After a deploy, nobody holds the parked reply any more.
  it.for(['is still there', 'shut down', 'died'])(
    'cancels a reply that waits for an approval when its server %s, and what waited behind it runs',
    async (fate, ctx) => {
      const d = await startDeployment(ctx, 'plain');
      const [owner, other] = await d.servers('owner', 'other');
      const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
      expect((await owner.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued')).error).toBeUndefined();
      if (fate === 'shut down') await owner.shutDown();
      if (fate === 'died') await owner.kill();

      expect(await other.ask({ cmd: 'abort', ...d.thread }, 'abort')).toMatchObject({ aborted: true });

      await until(async () => (await d.storedCount('queued answered')) > 0, 'the queued reply');
      expect((await other.ask({ cmd: 'approve', runId }, 'approved')).error).toBeDefined();
      expect(d.events('pay-executed')).toEqual([]);
      expect(d.events('model-open', 'Q')).toHaveLength(1);
      await until(async () => (await d.threadRun()) === null, 'the thread to be free');
    },
    180_000,
  );
});

// A `readOnly` turn writes nothing to the thread, so it neither holds it nor waits for it.
describe.concurrent.each(TWO_ENGINES)('%s: a read-only turn', engine => {
  it('two run at once on other servers while a turn holds the thread, and neither is shown as its turn', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, reader, second] = await d.servers('owner', 'reader', 'second');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    d.hold('B');
    const readerDone = reader.next('done');
    reader.send({ cmd: 'read', text: 'direct: hello' });
    await d.opened('B');
    expect(await second.ask({ cmd: 'read', text: 'inner: hello' }, 'done')).toMatchObject({ reply: 'inner answered' });
    expect(await second.ask({ cmd: 'history' }, 'history')).toMatchObject({ activeRunId: runId });
    d.release('B');
    expect(await readerDone).toMatchObject({ reply: 'B aPaid=false' });

    expect(d.events('model-close', 'first')).toEqual([]);
    const done = owner.next('done');
    d.release('first');
    expect(await done).toMatchObject({ reply: 'noted' });
    expect(d.events('admission-refused')).toEqual([]);
    const stored = await d.storedTexts();
    expect(stored.some(text => text.includes('hello') || text.includes('answered'))).toBe(false);
  }, 180_000);

  // Every step runs on the reader's server, so none of the read-only turn's parts are the watcher's own. A message the
  // watcher sends meanwhile starts its own turn at once, which the client reads after the one it was reading.
  it('a client on another server reads it as it comes, and a message sent there meanwhile starts its own turn', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [reader, watcher] = await Promise.all([d.server('reader'), d.server('watcher', { NO_WORKERS: '1' })]);
    await watcher.ask({ cmd: 'subscribe' }, 'sub');
    const { runId } = await reader.ask({ cmd: 'read', text: 'live: tell me' }, 'started');
    const done = reader.next('done');
    await until(() => textOf(watcher, runId).length > 0, 'the first part', 15_000);
    expect(await watcher.ask({ cmd: 'history' }, 'history')).toMatchObject({ activeRunId: null });
    const own = watcher.next('done');
    const sent = await watcher.ask({ cmd: 'signal', text: 'name: my name is Arthur' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'wake' } });
    const { runId: ownRunId, reply } = await own;
    expect(reply).toBe('noted');
    expect(reader.all('done')).toEqual([]);
    d.release('live');
    expect(await done).toMatchObject({ reply: 'one two' });
    await until(() => textOf(watcher, ownRunId).length > 0, 'the own turn');
    expect(textOf(watcher, runId)).toEqual(['one', ' two']);
    expect(textOf(watcher, ownRunId)).toEqual(['noted']);
  }, 180_000);
});
