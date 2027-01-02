/**
 * Messages to a thread whose turn runs on another server (COR-1713). The store names the thread's running turn, so a
 * server that never saw that turn still sends a message to it, saves it, or drops it as the message asks, and every
 * message is answered once. Each server is its own process; see `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  ENGINES,
  MEMORY,
  startDeployment,
  TWO_ENGINES,
  until,
  WITH_PLAIN,
} from '../test-fixtures/thread-admission.servers';
import type { Deployment, Engine, Server } from '../test-fixtures/thread-admission.servers';

/** A turn whose model call is held open on `owner`, and `cold`, started after it, which runs no steps itself. */
const turnRunningElsewhere = async (d: Deployment, coldEnv: Record<string, string> = {}) => {
  const owner = await d.server('owner');
  d.hold('first');
  const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
  await d.opened('first');
  const cold = await d.server('cold', { NO_WORKERS: '1', ...coldEnv });
  return { owner, cold, runId: runId as string };
};

describe.concurrent('default-off: a message from a server that reads the thread slowly', () => {
  // Which run holds the thread decides whether the message joins that run or starts one. A store that answers after a
  // lease renewal (a third of the lease TTL) still has the last word: read as an idle thread, the message would start a
  // turn that waits for the running one instead of joining it.
  it('reaches the running turn, starts no turn of its own, and is not left stored', async ctx => {
    const d = await startDeployment(ctx, 'default-off', { MASTRA_AGENT_THREAD_LEASE_TTL_MS: '3000' });
    const { owner, cold, runId } = await turnRunningElsewhere(d, { HOLDER_READ_DELAY_MS: '1500' });
    const sent = await cold.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    const done = owner.next('done');
    d.release('first');

    const ended = await done;
    expect(ended.runId).toBe(runId);
    expect(ended.error).toBeUndefined();
    expect(d.events('model-open', 'first').some(call => call.signal)).toBe(true);
    expect(cold.all('model-open')).toEqual([]);
    expect(cold.all('admission-refused')).toEqual([]);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);
});

describe.concurrent.each(TWO_ENGINES)('%s: a message from a server that never saw the running turn', engine => {
  it.for(['wake', 'persist'])(
    'sent with ifIdle %s, reaches it with its ifActive attributes',
    async (idle, ctx) => {
      const d = await startDeployment(ctx, engine);
      const { owner, cold, runId } = await turnRunningElsewhere(d);
      const sent = await cold.ask({ cmd: 'signal', idle, tagged: true, text: 'SIGNAL_T: also add a note' }, 'signal');
      expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
      const done = owner.next('done');
      d.release('first');
      expect(await done).toMatchObject({ runId });

      const { messages } = await d.memory.listMessages({ threadId: d.thread.threadId, perPage: false });
      const saved = messages.map(message => JSON.stringify(message)).filter(text => text.includes('SIGNAL_T'));
      expect(saved).toHaveLength(1);
      expect(saved[0]).toContain('while-running');
      expect(saved[0]).not.toContain('while-idle');
    },
    180_000,
  );

  // #31495: what to do with a message on an idle thread was decided from what the sending server had seen.
  it.for([
    ['persist', 'SIGNAL_T'],
    ['discard', 'SIGNAL_T'],
    ['persist', 'TRANSIENT_S'],
  ])(
    'sent with ifIdle %s (%s), reaches that turn once',
    async ([idle, text], ctx) => {
      const transient = text === 'TRANSIENT_S';
      const d = await startDeployment(ctx, engine);
      const { owner, cold, runId } = await turnRunningElsewhere(d);
      const sent = await cold.ask(
        { cmd: 'signal', active: 'deliver', idle, text: `${text}: also add a note`, transient },
        'signal',
      );
      expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
      const done = owner.next('done');
      d.release('first');

      expect(await done).toMatchObject({ runId });
      expect(d.events('model-open').filter(call => (transient ? call.transient : call.signal))).toHaveLength(1);
      expect(await d.storedCount(text!)).toBe(transient ? 0 : 1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );

  // ifActive persist saves the message without showing it to the turn; ifActive discard drops it.
  it('follows its ifActive behavior when that is not deliver', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { owner, cold } = await turnRunningElsewhere(d);
    const kept = await cold.ask({ cmd: 'signal', active: 'persist', idle: 'discard', text: 'SIGNAL_T kept' }, 'signal');
    expect(kept).toMatchObject({ accepted: { action: 'persist' } });
    expect(await d.storedCount('SIGNAL_T kept')).toBe(1);
    const dropped = await cold.ask(
      { cmd: 'signal', active: 'discard', idle: 'persist', text: 'SIGNAL_T dropped' },
      'signal',
    );
    expect(dropped).toMatchObject({ accepted: { action: 'discard' } });
    const done = owner.next('done');
    d.release('first');

    expect(await done).toMatchObject({ reply: 'noted' });
    expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
    expect(await d.storedCount('SIGNAL_T kept')).toBe(1);
    expect(await d.storedCount('SIGNAL_T dropped')).toBe(0);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);

  // The turn answers `persist` for a message pinned to it, and the sending server has to save it, whatever the message
  // says to do on an idle thread.
  it.for(['persist', 'discard'])(
    'meant for the running turn, to be saved while it runs, is saved (ifIdle %s)',
    async (idle, ctx) => {
      const d = await startDeployment(ctx, engine);
      const { owner, cold, runId } = await turnRunningElsewhere(d);
      const sent = await cold.ask(
        { cmd: 'signal', active: 'persist', idle, pin: runId, text: 'SIGNAL_T kept' },
        'signal',
      );
      expect(sent).toMatchObject({ accepted: { action: 'persist' } });
      expect(await d.storedCount('SIGNAL_T kept')).toBe(1);
      const done = owner.next('done');
      d.release('first');

      expect(await done).toMatchObject({ reply: 'noted' });
      expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
      expect(await d.storedCount('SIGNAL_T kept')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );

  // #34045: a message pinned to a run never lands in another one.
  it('meant for an earlier run is dropped, and one meant for the running turn is delivered (ifIdle persist)', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { owner, cold, runId } = await turnRunningElsewhere(d);
    const earlier = await cold.ask(
      { cmd: 'signal', idle: 'persist', pin: 'an-earlier-run', text: 'SIGNAL_T for the earlier run' },
      'signal',
    );
    expect(earlier).toMatchObject({ accepted: { action: 'discard' } });
    const current = await cold.ask(
      { cmd: 'signal', idle: 'persist', pin: runId, text: 'SIGNAL_T for this run' },
      'signal',
    );
    expect(current).toMatchObject({ accepted: { action: 'deliver', runId } });
    const done = owner.next('done');
    d.release('first');

    expect(await done).toMatchObject({ runId });
    expect(d.events('model-open').filter(call => call.signal)).toHaveLength(1);
    expect(await d.storedCount('for the earlier run')).toBe(0);
    expect(await d.storedCount('for this run')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);

  // The second message joins the first one's wake, which is still reading the thread's run: whichever of the two is
  // pinned to another run, that one is dropped and the other delivered.
  it.for([
    ['second', undefined, 'an-earlier-run'],
    ['first', 'an-earlier-run', undefined],
  ])(
    'of two sent together, the %s one, meant for another run, is dropped',
    async ([, firstPin, secondPin], ctx) => {
      const d = await startDeployment(ctx, engine);
      const { owner, cold, runId } = await turnRunningElsewhere(d, { HOLDER_READ_DELAY_MS: '1500' });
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
      expect(await d.storedCount('for the earlier run')).toBe(0);
      expect(await d.storedCount('for the thread')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );

  // Nothing takes the message as part of a turn, so it must be in the thread for the next one.
  it.for([
    ['the turn ends while the message is stored for it', { HOLD_SIGNAL_INSERT: '1' }],
    ["the thread's run can't be read", { FAIL_HOLDER_READ: '1' }],
  ] as Array<[string, Record<string, string>]>)(
    'sent with ifIdle persist, is saved once and shown to the next turn when %s',
    async ([, coldEnv], ctx) => {
      const d = await startDeployment(ctx, engine);
      const { owner, cold } = await turnRunningElsewhere(d, coldEnv);
      const sent = cold.next('signal');
      cold.send({ cmd: 'signal', idle: 'persist', text: 'SIGNAL_T: also add a note' });
      if (coldEnv.HOLD_SIGNAL_INSERT) await until(() => cold.all('signal-insert-held')[0], 'the insert to be held');
      else await sent;
      const done = owner.next('done');
      d.release('first');
      await done;
      await until(async () => (await d.threadRun()) === null, 'the turn to give up the thread');
      d.release('insert');

      expect(await sent).toMatchObject({ accepted: { action: 'persist' } });
      expect(await d.pendingSignals()).toEqual([]);
      expect(d.events('model-open').filter(call => call.signal)).toEqual([]);
      expect(await owner.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).toMatchObject({
        reply: 'name-known:true',
      });
      expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([true]);
      expect(await d.storedCount('SIGNAL_T')).toBe(1);
    },
    180_000,
  );

  it('sent with ifIdle persist to a parked approval, is taken once by the approval', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    const cold = await d.server('cold');
    const sent = await cold.ask({ cmd: 'signal', idle: 'persist', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });

    expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    expect(d.events('model-open').filter(call => call.signal)).toHaveLength(1);
    expect(await d.storedCount('SIGNAL_T')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);
});

// Nobody can go on with the reply of a plain agent, so a server that is alive answers what was sent to it.
describe.concurrent('plain: a message right after the server of the running reply was killed', () => {
  it.for([
    ['signal', 1],
    ['signal', 2],
    ['queue', 1],
  ] as const)(
    'sent with %s, is answered once with %i server(s) left',
    async ([cmd, left], ctx) => {
      const d = await startDeployment(ctx, 'plain');
      // Started before the crash: a server that starts after the dead run's claim ended answers at once.
      const [owner, ...servers] = (await d.servers(...['owner', 'one', 'two'].slice(0, left + 1))) as [Server, Server];
      d.hold('first');
      owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
      await d.opened('first');
      await owner.kill();

      const reply = cmd === 'queue' ? 'queued' : 'signal';
      const sent = await Promise.all(servers.map(server => server.ask({ cmd, text: 'direct: hello' }, reply)));
      for (const answer of sent) expect(answer.accepted).toMatchObject({ action: 'deliver' });

      servers[0]!.send({ cmd: 'subscribe' });
      await until(() => servers[0]!.all('sub').some(event => event.status === 'success'), 'the answer to succeed');
      await until(async () => (await d.threadRun()) === null, 'the thread to be free');
      await new Promise(resolve => setTimeout(resolve, 3_000));
      expect(d.events('model-open', 'B')).toHaveLength(1);
      expect(await d.storedCount('B aPaid', 'assistant')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );
});

// #31255, #33039: a message queued on one server joined the turn of another, and could overtake one queued before it.
describe.concurrent.each(WITH_PLAIN)('%s: messages queued on several servers that follow the thread', engine => {
  it.for(['ends', 'is stopped', 'is approved'])(
    'each get a turn of their own, in order, once the running turn %s',
    async (ending, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY['a function']);
      const servers = await d.servers('one', 'two', 'three');
      const [one, two, three] = servers as [Server, Server, Server];
      for (const server of servers) await server.ask({ cmd: 'subscribe' }, 'sub');
      const isApproval = ending === 'is approved';
      if (!isApproval) d.hold('first');
      const parked = isApproval
        ? await one.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked')
        : await one.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
      await d.opened(isApproval ? 'A-ask' : 'first');

      for (const [server, text] of [
        [two, 'queued: and then?'],
        [three, 'direct: hello'],
        [one, 'look: a later turn'],
      ] as const) {
        expect((await server.ask({ cmd: 'queue', text }, 'queued')).error).toBeUndefined();
      }
      expect(d.events('model-open')).toHaveLength(1);
      if (ending === 'ends') d.release('first');
      else if (ending === 'is stopped') await two.ask({ cmd: 'abort', ...d.thread }, 'abort');
      else await three.ask({ cmd: 'approve', runId: parked.runId }, 'approved');

      const later = () => d.events('model-open').filter(call => ['Q', 'B', 'L'].includes(call.who));
      await until(() => later().length >= 3, 'the three turns');
      await until(async () => (await d.threadRun()) === null, 'the thread to be free');
      expect(later().map(call => call.who)).toEqual(['Q', 'B', 'L']);
      expect(await d.pendingSignals()).toEqual([]);
    },
    240_000,
  );
});

describe.concurrent.each(TWO_ENGINES)('%s: a message queued from another server', engine => {
  // The next turn takes the queued message. Cancelling it after that cancels nothing, and it is answered once.
  it('cancelled after its turn took it, cancels nothing and is answered once', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, cold] = await d.servers('owner', 'cold');
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const queued = await cold.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued');
    expect(queued.error).toBeUndefined();

    d.hold('Q');
    d.release('first');
    await d.opened('Q');
    expect(await cold.ask({ cmd: 'cancel', ids: [queued.id] }, 'cancelled')).toMatchObject({ ids: [] });
    d.release('Q');

    await until(async () => (await d.storedCount('queued answered')) > 0, 'the follow-up reply');
    // A later turn runs after the follow-up's turn, so by then a second answer would be stored too.
    expect((await cold.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).error).toBeUndefined();
    // A queued message is stored as a `signal` message, not a `user` one.
    expect(await d.storedCount('queued: and then?')).toBe(1);
    expect(await d.storedCount('queued answered')).toBe(1);
    expect(d.events('model-open', 'Q')).toHaveLength(1);
  }, 180_000);

  // A client that got no reply in time sends it again, and can reach another server. (#25778)
  it('and sent again under its id, is answered once, and each attempt is told the same run', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, cold] = await d.servers('owner', 'cold');
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const queue = { cmd: 'queue', id: `retried-${d.events('model-open')[0]!.runId}`, text: 'queued: and then?' };
    const [one, two] = await Promise.all([owner.ask(queue, 'queued'), cold.ask(queue, 'queued')]);
    expect(one).toMatchObject({ accepted: { action: 'deliver' } });
    expect(two.accepted).toEqual(one.accepted);
    expect(await d.pendingSignals()).toHaveLength(1);

    d.release('first');
    await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the message');
    await until(async () => (await d.threadRun()) === null, 'its turn to give up the thread');
    for (const server of [owner, cold]) expect((await server.ask(queue, 'queued')).accepted).toEqual(one.accepted);
    expect((await cold.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).error).toBeUndefined();
    expect(d.events('model-open', 'Q')).toHaveLength(1);
    expect(await d.storedCount('queued: and then?')).toBe(1);
  }, 180_000);
});

// The message was only in that server's memory before, so it was lost with it (#32782, #25778).
describe.concurrent.each(ENGINES)('%s: a message queued on the server of the running turn', (engine: Engine) => {
  it('is answered once by another server when its own died before the turn ended', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    const queued = await owner.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued');
    expect(queued).toMatchObject({ accepted: { action: 'deliver' } });
    await owner.kill();
    d.release('first');

    const other = await d.server('other');
    expect((await other.ask({ cmd: 'stream', text: 'direct: hello' }, 'done', 120_000)).error).toBeUndefined();
    await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the queued message');
    // By the end of a later turn, a second answer would have been asked for too.
    expect((await other.ask({ cmd: 'stream', text: 'look: a later turn' }, 'done')).error).toBeUndefined();
    expect(d.events('model-open', 'Q').map(call => call.server)).toEqual(['other']);
    expect(await d.storedCount('queued: and then?')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 240_000);
});

// The server that started the turn runs none of its steps: another server's workers run them.
describe.concurrent('evented: a turn started on a server without workers', () => {
  const startedWithoutWorkers = async (d: Deployment) => {
    const starter = await d.server('starter', { NO_WORKERS: '1' });
    await d.server('worker');
    d.hold('first');
    const { runId } = await starter.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    return { starter, runId: runId as string };
  };

  // One turn, its steps on two workers. The worker running the turn's second model call is deployed away while that call
  // is held open: it takes no new events from then on, so the rest of the turn has to run on the other worker. The
  // server that started the turn dies meanwhile, which the turn does not need either.
  it('runs on in its other worker when the first one is deployed away mid-call, which reads the message sent meanwhile', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const starter = await d.server('starter', { NO_WORKERS: '1' });
    const workers = await d.servers('worker-1', 'worker-2');
    d.hold('M1');
    const { runId } = await starter.ask({ cmd: 'stream', text: 'multi: look the invoice up twice' }, 'started');
    const held = await d.opened('M1');
    const [leaving, staying] = held.server === 'worker-1' ? workers : [workers[1]!, workers[0]!];
    const stoppedBefore = leaving!.all('unsubscribed').filter(event => event.topic === 'workflows').length;
    leaving!.send({ cmd: 'shutdown' });
    await until(
      () => leaving!.all('unsubscribed').filter(event => event.topic === 'workflows').length > stoppedBefore,
      `${leaving!.label} to stop taking workflow events`,
    );
    const sent = await starter.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    await starter.kill();
    d.release('M1');
    await until(() => leaving!.exited, `${leaving!.label} to finish its step and exit`, 60_000);
    await until(async () => (await d.storedCount('multi done')) > 0, 'the turn to end', 90_000);
    await until(async () => (await d.threadRun()) === null, 'the thread to be free');

    // The held call ran on the leaving worker without the message; every call after it ran on the other one, which read
    // the message. The turn looked the invoice up twice, once per model call that asked.
    expect(held.signal).toBe(false);
    const later = d.events('model-open').filter(call => call.who.startsWith('M') && call.at > held.at);
    expect(later.length).toBeGreaterThan(0);
    expect(later.map(call => [call.server, call.signal])).toEqual(later.map(() => [staying!.label, true]));
    expect(later.at(-1)!.who).toBe('M2');
    expect(d.events('lookup-executed')).toHaveLength(2);
    expect(await d.storedCount('SIGNAL_T')).toBe(1);
    expect(await d.storedCount('multi done', 'assistant')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);

    // The next message is shown the whole turn: both lookups, the message and the reply.
    const next = await d.server('next', { NO_WORKERS: '1' });
    expect((await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).error).toBeUndefined();
    const asked = d.events('model-open', 'second');
    expect(asked.map(call => [call.server, call.lookups, call.signal])).toEqual([[staying!.label, 2, true]]);
    expect(asked[0]!.replies).toContain('multi done');
  }, 240_000);

  it('a message its server sends to it reaches it once', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const { starter, runId } = await startedWithoutWorkers(d);
    const sent = await starter.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    const done = starter.next('done');
    d.release('first');

    const ended = await done;
    expect(ended.runId).toBe(runId);
    expect(ended.error).toBeUndefined();
    expect(d.events('model-open', 'first').some(call => call.signal)).toBe(true);
    expect(d.events('model-open').filter(call => call.who !== 'first')).toEqual([]);
    expect(await d.storedCount('SIGNAL_T')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);

  // The server that started the turn keeps the message there for after the turn.
  it('a message queued on its server runs once after it, reading its reply', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const { starter } = await startedWithoutWorkers(d);
    expect((await starter.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued')).error).toBeUndefined();
    const done = starter.next('done');
    d.release('first');

    expect(await done).toMatchObject({ reply: 'noted' });
    await d.closed('Q');
    await until(async () => (await d.storedCount('queued answered')) > 0, 'the follow-up reply');
    expect(d.events('model-open', 'Q').map(call => call.replies)).toEqual([['noted']]);
    expect(await d.storedCount('queued: and then?')).toBe(1);
    expect(await d.storedCount('queued answered')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);
});

// With `autoResumeSuspendedTools`, a turn parked on a tool's question waits for the user's next message, which the
// next turn answers the question with (#30190), whichever server takes it and whether the one that asked is still up.
describe.concurrent('a turn waiting for the next message to answer its tool', () => {
  const parked = async (d: Deployment, followed = false) => {
    const follower = followed ? await d.server('follower', { NO_WORKERS: '1' }) : undefined;
    if (follower) await follower.ask({ cmd: 'subscribe' }, 'sub');
    const owner = await d.server('owner');
    const { runId } = await owner.ask({ cmd: 'park', text: 'book: a table' }, 'parked');
    await d.claimLapsed(runId, 'the turn to park');
    if (follower) await until(() => follower.all('sub').some(e => e.status === 'suspended'), 'the park to be seen');
    return { owner, follower, runId: runId as string };
  };
  const answeredOnce = async (d: Deployment) => {
    await until(async () => (await d.storedCount('booked')) > 0, 'the answer');
    expect(d.events('city-executed').map(event => event.city)).toEqual(['Paris']);
    // One call that answers the question and one that replies.
    expect(d.events('model-open', 'answer')).toHaveLength(2);
    expect(await d.storedCount('answer: Paris')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  };
  const AUTO = { AUTO_RESUME: '1' };

  // R11: after a shutdown or a crash, recovery may matter, so all three engines.
  describe.each(ENGINES)('%s', (engine: Engine) => {
    it.for([
      ['sent', 'shut down', 'never saw it'],
      ['sent', 'crashed', 'never saw it'],
      ['queued', 'shut down', 'followed it'],
    ])(
      'a message %s after the server that asked %s, from a server that %s, is answered once',
      async ([how, end, seen], ctx) => {
        const d = await startDeployment(ctx, engine, AUTO);
        const { owner, follower } = await parked(d, seen === 'followed it');
        if (end === 'crashed') await owner.kill();
        else await owner.shutDown();
        const spare = await d.server('spare');
        const other = follower ?? spare;
        const sent = await other.ask(
          { cmd: how === 'sent' ? 'signal' : 'queue', text: 'answer: Paris' },
          how === 'sent' ? 'signal' : 'queued',
        );
        expect(sent.error).toBeUndefined();
        await answeredOnce(d);
      },
      180_000,
    );
  });

  describe.each(TWO_ENGINES)('%s', engine => {
    it.for([
      ['sent', 'that never saw it'],
      ['queued', 'that followed it'],
    ])(
      'a message %s while the server that asked is up, from the server %s, is answered once',
      async ([how, from], ctx) => {
        const d = await startDeployment(ctx, engine, AUTO);
        const { follower } = await parked(d, from === 'that followed it');
        const sender = follower ?? (await d.server('other'));
        const sent = await sender.ask(
          { cmd: how === 'sent' ? 'signal' : 'queue', text: 'answer: Paris' },
          how === 'sent' ? 'signal' : 'queued',
        );
        expect(sent.error).toBeUndefined();
        await answeredOnce(d);
        // By the end of a later turn, a second answer would have been asked for too.
        sender.send({ cmd: 'stream', text: 'direct: hello' });
        await d.closed('B');
        await answeredOnce(d);
      },
      180_000,
    );

    it('a message sent after the question was asked again with auto-resume off waits for that turn', async ctx => {
      const d = await startDeployment(ctx, engine, AUTO);
      const { owner, runId } = await parked(d);
      const asked = await owner.ask({ cmd: 'answer', runId, city: '', autoResume: false }, 'answered');
      expect(asked.types).toContain('tool-call-suspended');
      await d.claimLapsed(runId, 'the turn to park again');
      await owner.kill();
      const other = await d.server('other');
      const sent = await other.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
      expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
      expect(await other.ask({ cmd: 'answer', runId, city: 'Paris' }, 'answered')).toMatchObject({ reply: 'booked' });
      expect(d.events('model-open').filter(call => call.signal).length).toBeGreaterThan(0);
      expect(await d.pendingSignals()).toEqual([]);
    }, 180_000);
  });
});
