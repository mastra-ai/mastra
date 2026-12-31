/**
 * Approvals across servers (COR-1713). A turn parked on a tool's approval lets go of the thread: other turns run
 * meanwhile, and the approval, given from any server, waits for the thread and runs its tool once. Messages sent to the
 * parked turn wait for it, even when the server that parked it is gone. Each server is its own process; see
 * `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_TTL,
  MEMORY,
  oneAtATime,
  overlap,
  startDeployment,
  TWO_ENGINES,
  until,
  WITH_PLAIN,
} from '../test-fixtures/thread-admission.servers';
import type { Deployment, Server } from '../test-fixtures/thread-admission.servers';

/** The thread is free, nothing waits, and the approved tool ran once. */
const settled = async (d: Deployment) => {
  await until(async () => (await d.threadRun()) === null, 'the thread to be free');
  expect(await d.pendingSignals()).toEqual([]);
  expect(d.events('pay-executed')).toHaveLength(1);
};

describe.concurrent.each(WITH_PLAIN)('%s: turns beside a pending approval', engine => {
  it('a direct turn started while an approved call runs waits for it and sees its result', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, other] = await d.servers('owner', 'other');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    // A plain run saves its suspension twice, and an approval that comes between the two is refused.
    if (engine === 'plain') await d.claimLapsed(runId);
    d.hold('A-resumed');
    owner.send({ cmd: 'approve', runId });
    await d.opened('A-resumed');
    other.send({ cmd: 'stream', text: 'direct: hello' });

    expect(await d.waitedOrWent('B')).toBe('waited');
    const ended = [owner.next('approved'), other.next('done')];
    d.release('A-resumed');
    const [approved, direct] = await Promise.all(ended);
    expect(approved).toMatchObject({ reply: 'A paid' });
    expect(direct).toMatchObject({ reply: 'B aPaid=true' });
    expect(d.events('pay-executed')).toHaveLength(1);
  }, 180_000);

  it('a message queued behind an approval runs once after a direct turn from another server, and the approval still runs', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    expect((await owner.ask({ cmd: 'queue', text: 'queued: and then?' }, 'queued')).error).toBeUndefined();
    const other = await d.server('other');
    expect(await other.ask({ cmd: 'stream', text: 'direct: hello' }, 'done')).toMatchObject({
      reply: 'B aPaid=false',
    });

    await until(async () => (await d.storedCount('queued answered')) > 0, 'the queued reply');
    const queued = d.events('model-open', 'Q');
    expect(queued).toHaveLength(1);
    expect(queued[0]!.replies).toContain('B aPaid=false');
    expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    expect(d.events('pay-executed')).toHaveLength(1);
    expect(await d.storedCount('queued: and then?')).toBe(1);
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);

  // The turn of another agent takes the parked run's claim over. The approval may never come, so what the takeover left
  // behind can be cleaned up, and it still refuses a late write of the execution that asked.
  it("another agent's turn on another server runs while an approval is pending, and the approved tool runs once after it", async ctx => {
    const d = await startDeployment(ctx, engine);
    const [owner, other] = await d.servers('owner', 'other');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    await d.claimLapsed(runId, 'the parked turn to settle');
    const { generation, ownerId } = (await d.workflows.getRunOwnership({ runId }))!;

    const direct = await other.ask({ cmd: 'stream', agent: 'billing', text: 'direct: hello' }, 'done', 30_000);
    expect(direct.error).toBeUndefined();
    expect(direct.reply).toBe('B aPaid=false');
    expect(d.events('pay-executed')).toEqual([]);
    expect(await d.memoryFence(runId)).toEqual({ generation: generation + 1, retired: true });
    await expect(
      d.memory.updateThread({
        id: d.thread.threadId,
        title: 'late',
        metadata: {},
        fence: { runId, generation, ownerId },
      }),
    ).rejects.toMatchObject({ name: 'RunFenceConflictError' });

    expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    await settled(d);
  }, 180_000);
});

describe.concurrent.each(WITH_PLAIN)('%s: a message to a turn parked on an approval', engine => {
  // #30797: the message waits in storage for the parked turn, not in the server it was sent to or on the bus. One is
  // sent from the server that parked the turn, one from a server that started after it parked and never saw the run;
  // neither starts a turn. Approved from a third server after the first died, the turn takes both once.
  it.for(['an instance', 'a function'])(
    'reaches the turn once when another server approves it after the server that parked it died (memory is %s)',
    async (memoryIs, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY[memoryIs]);
      const owner = await d.server('owner');
      const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
      const fromOwner = await owner.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
      expect(fromOwner).toMatchObject({ accepted: { action: 'deliver', runId } });
      const cold = await d.server('cold');
      const fromCold = await cold.ask({ cmd: 'signal', text: 'SIGNAL_T: and one from elsewhere' }, 'signal');
      expect(fromCold).toMatchObject({ accepted: { action: 'deliver', runId } });
      await owner.kill();
      expect(await d.pendingSignals()).toHaveLength(2);

      const approver = await d.server('approver');
      const approvedAt = Date.now();
      expect(await approver.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
      expect(d.events('pay-executed')).toHaveLength(1);
      // No turn ran for the messages: the only model call before the approval is the parked turn's own.
      const calls = d.events('model-open');
      expect(calls.filter(call => call.at < approvedAt).map(call => call.who)).toEqual(['A-ask']);
      const resumed = d.events('model-open', 'A-resumed');
      // On evented any live server's workers may run the resumed step.
      expect(resumed.map(call => call.server)).not.toContain('owner');
      expect(resumed.some(call => call.signal)).toBe(true);
      expect(cold.all('done')).toEqual([]);
      expect(await d.storedCount('also add a note')).toBe(1);
      expect(await d.storedCount('from elsewhere')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );

  // The server that parked the turn shut down, as in a deploy. Sent or queued, the message waits for the decision,
  // which another server takes, and is answered once whether the tool was approved or declined.
  it.for([
    ['sent', 'approves'],
    ['queued', 'declines'],
  ])(
    'a message %s after the server that parked it shut down is answered once after another server %s',
    async ([how, decides], ctx) => {
      const d = await startDeployment(ctx, engine);
      const owner = await d.server('owner');
      const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
      await owner.shutDown();
      const other = await d.server('other');
      const sent = await other.ask(
        { cmd: how === 'sent' ? 'signal' : 'queue', text: 'direct: SIGNAL_T hello' },
        how === 'sent' ? 'signal' : 'queued',
      );
      expect(sent).toMatchObject({ accepted: { action: 'deliver' } });
      // A queued message has a turn of its own, and its sender is told that turn's run.
      if (how === 'sent') expect(sent.accepted.runId).toBe(runId);
      else expect(sent.accepted.runId).not.toBe(runId);
      expect(await d.pendingSignals()).toHaveLength(1);
      expect(d.events('model-open').map(call => call.who)).toEqual(['A-ask']);

      const approved = await other.ask({ cmd: 'approve', runId, decline: decides === 'declines' }, 'approved');
      expect(approved.error).toBeUndefined();
      await until(async () => (await d.storedCount('B aPaid=')) > 0, 'the answer');
      expect(d.events('pay-executed')).toHaveLength(decides === 'approves' ? 1 : 0);
      // By the end of a later turn, a second answer would have been asked for too.
      expect((await other.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done')).error).toBeUndefined();
      expect(d.events('model-open', 'B')).toHaveLength(1);
      expect(await d.storedCount('SIGNAL_T')).toBe(1);
      expect(await d.storedCount('B aPaid=')).toBe(1);
      expect(await d.pendingSignals()).toEqual([]);
    },
    180_000,
  );

  // A transient message the turn took before it parked does not reach the direct turn that runs meanwhile. A message
  // from a server that never saw the run reaches it once it was approved, on evented where its steps run elsewhere.
  if (engine === 'evented') {
    it('a message from a server that never saw the run reaches the resumed approval, and nothing else', async ctx => {
      const d = await startDeployment(ctx, engine);
      const [owner, other] = await d.servers('owner', 'other');
      // The transient message arrives while the run's first model call is open, so the run takes it before it parks.
      d.hold('A-first');
      const parked = owner.next('parked');
      owner.send({ cmd: 'park', text: 'pay:signal the invoice' });
      await d.opened('A-first');
      expect(await owner.ask({ cmd: 'transient', text: 'TRANSIENT_S' }, 'transient')).toMatchObject({
        accepted: { action: 'deliver' },
      });
      d.release('A-first');
      const { runId } = await parked;
      expect(await other.ask({ cmd: 'stream', text: 'direct: hello' }, 'done')).toMatchObject({
        reply: 'B aPaid=false',
      });

      d.hold('A-resumed');
      const approved = owner.next('approved');
      owner.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
      const cold = await d.server('cold');
      expect(await cold.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal')).toMatchObject({
        accepted: { action: 'deliver' },
      });
      // The sender is answered once the message is published, before the run's server stores it and cuts the held
      // call short to take it. Released earlier, the call would finish and the message would take a step of its own.
      await until(
        () =>
          d.events('model-close', 'A-resumed').some(call => call.aborted) ||
          d.events('model-open', 'A-resumed').some(call => call.signal),
        'the resumed run to take the message',
      );
      d.release('A-resumed');
      expect(await approved).toMatchObject({ reply: 'A paid' });

      expect(d.events('model-open', 'B').map(call => call.transient)).toEqual([false]);
      expect(d.events('model-open', 'A-resumed').some(call => call.signal)).toBe(true);
      expect(d.events('model-open').filter(call => call.signal && call.who !== 'A-resumed')).toEqual([]);
    }, 180_000);
  }
});

// R4: a turn that asks for an approval gives up the thread to a turn already waiting for it, not only to later ones.
// These run at the lease TTL production uses, whose recheck of the holder comes 15 s after the wait began: a park the
// waiters missed shows as a 15 s stall.
describe.concurrent.each(TWO_ENGINES)('%s: a turn asks for an approval while others wait for the thread', engine => {
  type Label = 'owner' | 'other' | 'third';
  /**
   * `owner` parks a turn on an approval while `waiters` wait for the thread. `holds` are taken before the turn that
   * asks goes on, so a waiter that runs at once can't miss them.
   */
  const parkWithWaiters = async (
    d: Deployment,
    waiters: Array<{ on: Label; cmd: Record<string, unknown> }>,
    holds: string[] = [],
  ) => {
    const owner = await d.server('owner');
    d.hold('A-ask');
    owner.send({ cmd: 'park', text: 'pay: the invoice' });
    await d.opened('A-ask');
    // Started only now, so no worker of theirs runs a step of the turn that asks.
    const labels = [...new Set(waiters.map(waiter => waiter.on))].filter(label => label !== 'owner');
    const started = await d.servers(...labels);
    const servers: Partial<Record<Label, Server>> = { owner };
    labels.forEach((label, i) => (servers[label] = started[i]));
    for (const { on, cmd } of waiters) servers[on]!.send({ cmd: 'stream', ...cmd });
    const remote = waiters.filter(waiter => waiter.on !== 'owner').length;
    await until(
      () => new Set(d.events('admission-refused').map(event => event.runId)).size >= remote,
      'the later turns to wait',
    );
    // A turn on the owner waits in its thread runtime, before it asks the store: it is past that once it answers.
    if (remote < waiters.length) await owner.ask({ cmd: 'history' }, 'history');
    const parked = owner.next('parked');
    for (const who of holds) d.hold(who);
    d.release('A-ask');
    return { owner, servers, parked, asked: async () => (await d.closed('A-ask')).at };
  };
  const doneOn = (server: Server, timeoutMs = 60_000) =>
    until(() => server.all('done')[0], `${server.label} "done"`, timeoutMs);

  // The same server waits in its thread runtime, another server in the store; the agent of the waiting turn does not
  // change which.
  it.for([
    ['another server', 'support'],
    ['the same server', 'billing'],
  ])(
    'a turn waiting on %s (agent %s) runs at once, and the approval works after it',
    async ([where, agent], ctx) => {
      const d = await startDeployment(ctx, engine, DEFAULT_TTL);
      const on = where === 'the same server' ? 'owner' : 'other';
      const { owner, servers, parked, asked } = await parkWithWaiters(d, [
        { on, cmd: { agent, text: 'direct: hello' } },
      ]);
      const { runId } = await parked;
      const done = await doneOn(servers[on]!, 30_000);
      expect(done.error).toBeUndefined();
      expect(done.reply).toBe('B aPaid=false');
      expect((await d.opened('B')).at - (await asked())).toBeLessThan(5_000);
      expect(d.events('pay-executed')).toEqual([]);

      expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
      oneAtATime(d);
      await settled(d);
    },
    180_000,
  );

  it('two waiting turns run one after another, each reading the one before it', async ctx => {
    const d = await startDeployment(ctx, engine, DEFAULT_TTL);
    const { owner, servers, parked, asked } = await parkWithWaiters(d, [
      { on: 'other', cmd: { text: 'direct: hello' } },
      { on: 'third', cmd: { text: 'queued: and now?' } },
    ]);
    const { runId } = await parked;
    const [b, q] = await Promise.all([doneOn(servers.other!), doneOn(servers.third!)]);
    expect([b.error, q.error]).toEqual([undefined, undefined]);
    expect(Math.max(b.at, q.at) - (await asked())).toBeLessThan(10_000);
    const [firstTurn, secondTurn] = d.events('model-open').filter(call => ['B', 'Q'].includes(call.who));
    expect(secondTurn!.replies).toContain(firstTurn!.who === 'B' ? 'B aPaid=false' : 'queued answered');
    expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    oneAtATime(d);
    await settled(d);
  }, 180_000);

  it('an approval given while the turn that waited runs waits for it, and runs as soon as it ends', async ctx => {
    const d = await startDeployment(ctx, engine, DEFAULT_TTL);
    const { owner, servers, parked } = await parkWithWaiters(
      d,
      [{ on: 'other', cmd: { text: 'direct: hello' } }],
      ['B'],
    );
    const { runId } = await parked;
    await d.opened('B');
    const refused = owner.all('admission-refused').length;
    owner.send({ cmd: 'approve', runId });
    await until(() => owner.all('admission-refused').length > refused, 'the approval to wait');
    d.release('B');
    const approved = await until(() => owner.all('approved')[0], 'the approval to run', 30_000);
    expect(approved.reply).toBe('A paid');
    const other = await doneOn(servers.other!);
    expect(other.error).toBeUndefined();
    // From the end of the turn, not of its model call: the turn still has its last steps to run after that.
    expect((await d.opened('A-resumed')).at - other.at).toBeLessThan(5_000);
    expect(
      overlap(
        { open: d.events('model-open', 'A-resumed'), close: d.events('model-close', 'A-resumed') },
        { open: d.events('model-open', 'B'), close: d.events('model-close', 'B') },
      ),
    ).toBe(false);
    await settled(d);
  }, 180_000);

  // The approval is sent as its prompt arrives, while the waiting turn takes the thread over: either goes first.
  it('an approval given at once beside a turn waiting on another server: both run once, one after the other', async ctx => {
    const d = await startDeployment(ctx, engine, DEFAULT_TTL);
    const { owner, servers, parked } = await parkWithWaiters(d, [{ on: 'other', cmd: { text: 'direct: hello' } }]);
    const { runId, at } = await parked;
    owner.send({ cmd: 'approve', runId });
    const approved = await until(() => owner.all('approved')[0], 'the approval to run', 60_000);
    const done = await doneOn(servers.other!);
    expect(approved.reply).toBe('A paid');
    expect(done.error).toBeUndefined();
    expect(Math.max(approved.at, done.at) - at).toBeLessThan(10_000);
    oneAtATime(d);
    await settled(d);
  }, 180_000);

  // Not waiting yet: the turn is sent as the prompt arrives, and may find the asking turn a moment before it lets go.
  it('a turn sent as the approval prompt arrives runs at once', async ctx => {
    const d = await startDeployment(ctx, engine, DEFAULT_TTL);
    const { owner, servers, parked } = await parkWithWaiters(d, [{ on: 'other', cmd: { text: 'direct: hello' } }]);
    const { runId, at } = await parked;
    owner.send({ cmd: 'stream', text: 'queued: and now?' });
    const late = await doneOn(owner);
    expect(late.error).toBeUndefined();
    expect((await doneOn(servers.other!)).error).toBeUndefined();
    expect(late.at - at).toBeLessThan(10_000);
    expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    oneAtATime(d);
    await settled(d);
  }, 180_000);

  // The turn that waited is the running reply now, on every server: a stop is for it, not for the run it waited for.
  // Each way of stopping finds the running turn its own way.
  it.for([
    ['the abort route', undefined],
    ['abortThreadStream()', 'abortThreadStream'],
    ['a subscription', 'subscription'],
  ])(
    'a stop through %s on the server that parked stops the turn that waited, and the approval works after it',
    async ([, via], ctx) => {
      const d = await startDeployment(ctx, engine, DEFAULT_TTL);
      const { owner, servers, parked } = await parkWithWaiters(
        d,
        [{ on: 'other', cmd: { text: 'direct: hello' } }],
        ['B'],
      );
      const { runId } = await parked;
      await d.opened('B');
      if (via === 'subscription') await owner.ask({ cmd: 'subscribe' }, 'sub');
      const stopped = servers.other!.next('done');
      expect(await owner.ask({ cmd: 'abort', ...d.thread, via }, 'abort')).toMatchObject({ aborted: true });
      expect(await d.closed('B')).toMatchObject({ aborted: true });
      expect((await stopped).reply).toBe('');

      expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
      await settled(d);
    },
    180_000,
  );

  // The turn that waited has the thread and is still preparing: no client has heard of it yet.
  it.for([
    ['the abort route', undefined],
    ['a subscription', 'subscription'],
  ])(
    'a stop through %s before the turn that waited is announced leaves the approval answerable',
    async ([, via], ctx) => {
      const d = await startDeployment(ctx, engine, { HOLD_PREPARE: '1', ...DEFAULT_TTL });
      const { owner, servers, parked } = await parkWithWaiters(
        d,
        [{ on: 'other', cmd: { text: 'direct: hello' } }],
        ['prepare'],
      );
      const { runId } = await parked;
      await until(() => servers.other!.all('preparing')[0], 'the turn that waited to get the thread');
      if (via === 'subscription') await owner.ask({ cmd: 'subscribe' }, 'sub');
      expect(await owner.ask({ cmd: 'abort', ...d.thread, via }, 'abort')).toMatchObject({ aborted: true });
      const ended = servers.other!.next('done');
      d.release('prepare');
      await ended;
      expect(d.events('model-open', 'B')).toEqual([]);

      expect(await owner.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
      await settled(d);
    },
    180_000,
  );
});

// R4, R22: the run announces that it parked a second time, once it gave up its claim. An approval can be faster than
// that: the announcement then reaches servers on which the run already runs again, and must not park it there.
describe.concurrent.each(TWO_ENGINES)('%s: a run approved before it was heard to let go of the thread', engine => {
  it.for(['owner', 'other'])(
    'still counts as running on server %s, which approved it',
    async (on, ctx) => {
      const d = await startDeployment(ctx, engine);
      const all = await Promise.all(['owner', 'other', 'watcher'].map(label => d.server(label, { LATE_PARK: '1' })));
      const [owner, other, watcher] = all as [Server, Server, Server];
      const approver = on === 'owner' ? owner : other;
      for (const server of all) await server.ask({ cmd: 'subscribe' }, 'sub');
      const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
      await until(() => d.events('park-repeat-held')[0], 'the run to let go of the thread');
      d.hold('A-resumed');
      approver.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
      const heard = new Map(all.map(server => [server, server.all('park-heard').length]));
      d.release('park-repeat');
      await until(
        () => [...heard].every(([server, before]) => before > 0 && server.all('park-heard').length >= 2 * before),
        'every server to hear it',
      );

      // A server that stops says of each run it held whether it waits for an approval or was cut off. On evented another
      // server goes on with the run instead.
      await approver.shutDown();
      const statuses = () =>
        watcher.all('sub').flatMap(part => (part.runId === runId && part.status ? [part.status] : []));
      if (engine !== 'evented') await until(() => statuses().length > 1, 'the client to be told', 10_000);
      expect(statuses().slice(0, 2)).toEqual(engine === 'evented' ? ['suspended'] : ['suspended', 'interrupted']);
      expect(d.events('pay-executed')).toHaveLength(1);
    },
    180_000,
  );
});
