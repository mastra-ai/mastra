/**
 * A message stored for the thread's next turn (COR-1713). It starts a follow-up on the server whose turn ended. Before
 * that follow-up gets the thread, a direct turn from another server can take the thread and, with it, the message; the
 * follow-up then stops without a word, and the message is answered once either way. Each server is its own process;
 * see `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import { MEMORY, startDeployment, TWO_ENGINES, until } from '../test-fixtures/thread-admission.servers';
import type { Deployment, Engine, Server } from '../test-fixtures/thread-admission.servers';

const QUESTION = 'queued: and then?';

type Door = { d: Deployment; one: Server; two: Server; id?: string; runId: string };

/**
 * A turn of `one` ended with `text` stored for the next turn, whose follow-up is held as it is about to ask for the
 * thread. `release('admit')` lets it ask.
 */
const followUpAtTheDoor = async (
  d: Deployment,
  {
    text = QUESTION,
    how = 'queued',
    oneEnv = {},
    twoEnv = {},
    watched = false,
  }: {
    text?: string;
    how?: string;
    oneEnv?: Record<string, string>;
    twoEnv?: Record<string, string>;
    watched?: boolean;
  } = {},
): Promise<Door> => {
  const [one, two] = await Promise.all([d.server('one', { HOLD_ADMIT: '1', ...oneEnv }), d.server('two', twoEnv)]);
  if (watched) for (const server of [one, two]) await server.ask({ cmd: 'subscribe' }, 'sub');
  d.hold('first');
  one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
  await d.opened('first');
  d.hold('admit');
  let id: string | undefined;
  if (how === 'queued') {
    const queued = await two.ask({ cmd: 'queue', text }, 'queued');
    expect(queued).toMatchObject({ accepted: { action: 'deliver' } });
    id = queued.id;
    d.release('first');
  } else {
    // The turn took its last messages, and its close is on its way to the database.
    d.hold('close');
    d.release('first');
    await until(() => d.events('close-held')[0], "the first turn's close");
    expect(await one.ask({ cmd: 'signal', text }, 'signal')).toMatchObject({ accepted: { action: 'deliver' } });
    d.release('close');
  }
  const { runId } = await until(() => one.all('admitting')[0], 'the follow-up to ask for the thread');
  return { d, one, two, id, runId };
};

/** The follow-up is over: dropped, or, as before the fix, it made its own request. */
const dropped = ({ d, runId }: Door) =>
  until(
    () => d.events('input-gone').some(event => event.runId === runId) || d.events('model-open', 'Q').length > 1,
    'the follow-up to be dropped',
    120_000,
  );

/** A later turn runs, so nothing holds the thread, and nothing is left waiting. */
const threadGoesOn = async (d: Deployment, on: Server) => {
  expect((await on.ask({ cmd: 'stream', text: 'look: a later turn' }, 'done', 90_000)).error).toBeUndefined();
  expect(await d.pendingSignals()).toEqual([]);
};

describe.concurrent.each(TWO_ENGINES)('%s: a follow-up of a stored message', engine => {
  // The direct turn takes the thread first and answers the message; the follow-up then finds it taken and stops.
  it('a message sent for the next turn is answered once when a direct turn takes it first', async ctx => {
    const d = await startDeployment(ctx, engine, MEMORY['a function']);
    const door = await followUpAtTheDoor(d, { how: 'sent' });
    expect(await door.two.ask({ cmd: 'stream', text: 'direct: hello' }, 'done')).toMatchObject({
      reply: 'queued answered',
    });
    d.release('admit');
    await dropped(door);
    await threadGoesOn(d, door.two);
    expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'L']);
    expect(await d.storedCount(QUESTION)).toBe(1);
    expect(await d.storedCount('queued answered')).toBe(1);
  }, 180_000);

  // A queued message has a turn of its own, as its sender, so the direct turn leaves it alone (#32782). When the server
  // about to start that turn dies, the one that queued the message starts it.
  it.for(['starts it later', 'dies'])(
    'a message queued for the next turn is answered once when a direct turn gets the thread first and its server %s',
    async (then, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY['an instance']);
      const { one, two } = await followUpAtTheDoor(d);
      expect(await two.ask({ cmd: 'stream', text: 'direct: hello' }, 'done')).toMatchObject({ reply: 'B aPaid=false' });
      if (then === 'dies') await one.kill();
      d.release('admit');
      await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the message');
      await threadGoesOn(d, two);
      expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'B', 'Q', 'L']);
      if (then === 'dies') expect(d.events('model-open', 'Q')[0]!.server).toBe('two');
      expect(await d.storedCount(QUESTION)).toBe(1);
      expect(await d.storedCount('queued answered')).toBe(1);
    },
    180_000,
  );

  // The other order: the follow-up gets the thread and answers, and the direct turn waits for it.
  it('a message is answered once when its follow-up gets the thread before the direct turn', async ctx => {
    const d = await startDeployment(ctx, engine);
    const door = await followUpAtTheDoor(d);
    const { two } = door;
    d.hold('Q');
    d.release('admit');
    await d.opened('Q');
    const direct = two.next('done');
    two.send({ cmd: 'stream', text: 'direct: hello' });
    await until(() => two.all('admission-refused')[0], 'the direct turn to wait');
    d.release('Q');
    expect(await direct).toMatchObject({ reply: 'B aPaid=false' });
    await threadGoesOn(d, two);
    expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'B', 'L']);
    expect(d.events('input-gone')).toEqual([]);
    expect(await d.storedCount(QUESTION)).toBe(1);
  }, 180_000);

  it('a message is answered once when a direct turn was already waiting for the thread', async ctx => {
    const d = await startDeployment(ctx, engine);
    const [one, two] = await d.servers('one', 'two');
    d.hold('first');
    one.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    await two.ask({ cmd: 'queue', text: QUESTION }, 'queued');
    two.send({ cmd: 'stream', text: 'direct: hello' });
    expect(await d.waitedOrWent('B')).toBe('waited');
    const done = two.next('done');
    d.release('first');
    expect((await done).error).toBeUndefined();
    await d.closed('Q');
    await threadGoesOn(d, two);
    expect(d.events('model-open', 'Q')).toHaveLength(1);
    expect(await d.storedCount(QUESTION)).toBe(1);
  }, 180_000);

  // What waits behind the dropped follow-up: sent to it on its server while it waits, or queued from another server
  // while the turn that took the message runs, so stored.
  it.for([
    ['sent on its server', 'one', 'signal'],
    ['queued from the server of the other turn', 'two', 'queue'],
  ] as const)(
    'a message %s behind a dropped follow-up is answered once',
    async ([, sender, cmd], ctx) => {
      const d = await startDeployment(ctx, engine);
      const door = await followUpAtTheDoor(d, { how: 'sent' });
      d.hold('Q');
      door.two.send({ cmd: 'stream', text: 'direct: hello' });
      await d.opened('Q');
      const answer = await door[sender].ask(
        { cmd, text: 'ask: what is my name?' },
        cmd === 'queue' ? 'queued' : 'signal',
      );
      expect(answer).toMatchObject({ accepted: { action: 'deliver' } });
      d.release('admit');
      await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
      d.release('Q');
      await dropped(door);
      await until(async () => (await d.storedCount('name-known:true')) > 0, 'the answer to the message behind it');
      await threadGoesOn(d, door.two);
      expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'Q', 'second', 'L']);
      expect(await d.storedCount('ask: what is my name?')).toBe(1);
      expect(await d.storedCount(QUESTION)).toBe(1);
    },
    180_000,
  );

  // Another turn got the thread first and waits for an approval. The follow-up neither takes the thread from it nor
  // starts a turn with what was sent to it since: the queued message is answered once the approved turn ended.
  it('a follow-up leaves a turn waiting for an approval, and the message sent to that turn, alone', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { one, two, runId: followUpRunId } = await followUpAtTheDoor(d);
    const { runId } = await two.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    const sent = await two.ask({ cmd: 'signal', text: 'TRANSIENT_S: a note for the approval' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    d.release('admit');
    await until(
      () => one.all('admission-refused').some(event => event.runId === followUpRunId),
      'the follow-up to be refused',
    );
    expect(await two.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the queued message');
    await threadGoesOn(d, one);
    const calls = d.events('model-open');
    expect(calls.map(call => call.who)).toEqual(['first', 'A-ask', 'A-resumed', 'Q', 'L']);
    expect(calls.map(call => call.transient)).toEqual([false, false, true, true, true]);
    expect(d.events('admitted-past')).toEqual([]);
    expect(await d.storedCount(QUESTION)).toBe(1);
    expect(await d.storedCount('a note for the approval')).toBe(1);
  }, 180_000);

  it('clients on both servers see nothing of a dropped follow-up', async ctx => {
    const d = await startDeployment(ctx, engine);
    // A server that follows the thread keeps a message queued on it itself, so the message is a sent one.
    const door = await followUpAtTheDoor(d, { how: 'sent', watched: true });
    const { one, two, runId } = door;
    d.hold('Q');
    const { runId: directRunId } = await two.ask({ cmd: 'stream', text: 'direct: hello' }, 'started');
    await d.opened('Q');
    d.release('admit');
    await until(() => one.all('admission-refused')[0], 'the follow-up to wait');
    for (const server of [one, two]) {
      expect(await server.ask({ cmd: 'history' }, 'history')).toMatchObject({ activeRunId: directRunId });
    }
    d.release('Q');
    await dropped(door);
    await threadGoesOn(d, two);
    for (const server of [one, two]) {
      await until(
        () => server.all('sub').some(part => part.part === 'text-delta' && part.text === 'looked'),
        `${server.label} to see the later turn`,
      );
      const parts = server.all('sub');
      expect(parts.filter(part => part.runId === runId)).toEqual([]);
      expect(parts.filter(part => part.part === 'error' || part.status === 'failed')).toEqual([]);
      expect(parts.filter(part => part.part === 'start')).toHaveLength(3);
      await until(
        async () => (await server.ask({ cmd: 'history' }, 'history')).activeRunId === null,
        `${server.label} to show no running turn`,
      );
    }
  }, 180_000);

  it('a message cancelled on the other server while its follow-up waits for the thread is not answered', async ctx => {
    const d = await startDeployment(ctx, engine);
    const door = await followUpAtTheDoor(d);
    const { two, id } = door;
    // The other turn got the thread and has not taken the thread's messages yet.
    d.hold('claim');
    const direct = two.next('done');
    two.send({ cmd: 'stream', text: 'direct: hello' });
    await until(() => d.events('claim-held')[0], 'the direct turn to get the thread');
    d.release('admit');
    await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
    expect(await two.ask({ cmd: 'cancel', ids: [id] }, 'cancelled')).toMatchObject({ ids: [id] });
    d.release('claim');
    expect(await direct).toMatchObject({ reply: 'B aPaid=false' });
    await until(() => d.events('input-gone')[0], 'the follow-up to be dropped');
    await threadGoesOn(d, two);
    expect(d.events('model-open').map(call => call.who)).toEqual(['first', 'B', 'L']);
    expect(await d.storedCount(QUESTION)).toBe(0);
  }, 180_000);

  it('a follow-up is shown its message once, also after an approval from another server', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { one, two, runId } = await followUpAtTheDoor(d, { text: 'pay: the invoice' });
    d.release('admit');
    await d.closed('A-ask');
    await until(
      async () =>
        (await d.workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-loop', runId }))?.status ===
        'suspended',
      'the follow-up to wait for the approval',
    );
    expect(await two.ask({ cmd: 'approve', runId }, 'approved')).toMatchObject({ reply: 'A paid' });
    await threadGoesOn(d, one);
    const calls = d.events('model-open').filter(call => call.who.startsWith('A-'));
    expect(calls.map(call => call.who)).toEqual(['A-ask', 'A-resumed']);
    const shown = calls.map(call => call.asked.filter((text: string) => text.includes('the invoice')).length);
    expect(shown).toEqual([1, 1]);
    expect(await d.storedCount('the invoice')).toBe(1);
  }, 180_000);
});

// A server dies with the message taken and unanswered. Recovery decides who answers it, so every recovery setting.
describe.concurrent.each([
  ['default-off', {}],
  ['default-auto', {}],
  ['evented', {}],
  ['evented', { RECOVERY_AUTO: '1' }],
] as Array<[Engine, Record<string, string>]>)('%s %o: a follow-up and a server that dies', (engine, env) => {
  const recovers = engine === 'default-auto' || 'RECOVERY_AUTO' in env;

  // The other turn took the message, and the server that made its model call dies before answering. That server is
  // the one that started the turn: on evented the follow-up's server runs no steps.
  it('a message another turn took and left unanswered when its server died is answered once', async ctx => {
    const d = await startDeployment(ctx, engine, env);
    // Only a sent message is taken by another turn. A queued one always has its own.
    const oneEnv = engine === 'evented' ? { NO_WORKERS: '1' } : undefined;
    const door = await followUpAtTheDoor(d, { how: 'sent', oneEnv });
    const { two, runId } = door;
    d.hold('Q');
    two.send({ cmd: 'stream', text: 'direct: hello' });
    expect((await d.opened('Q')).server).toBe('two');
    d.release('admit');
    await until(() => door.one.all('admission-refused')[0], 'the follow-up to wait');
    await two.kill();
    d.release('Q');
    const three = await d.server('three');
    await until(async () => (await d.storedCount('queued answered')) > 0, 'the answer to the message', 120_000);
    if (recovers) await until(() => d.events('input-gone')[0], 'the follow-up to be dropped');
    await threadGoesOn(d, three);
    expect(d.events('model-close', 'Q').filter(call => !call.aborted)).toHaveLength(1);
    expect(d.events('input-gone').map(event => event.runId)).toEqual(recovers ? [runId] : []);
    expect(await d.storedCount(QUESTION)).toBe(1);
  }, 240_000);

  it('a follow-up whose server died mid-reply has its message shown once to the call that answers it', async ctx => {
    const d = await startDeployment(ctx, engine, env);
    // Only the follow-up's server runs steps, so on evented no other worker keeps its run alive.
    const { one, runId } = await followUpAtTheDoor(d, { twoEnv: { NO_WORKERS: '1' } });
    d.hold('Q');
    d.release('admit');
    expect((await d.opened('Q')).server).toBe('one');
    await one.kill();
    d.release('Q');
    const next = await d.server('three');
    expect((await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 120_000)).error).toBeUndefined();
    const answering = d.events('model-open').filter(call => call.asked.some((t: string) => t.includes(QUESTION)));
    expect(answering.length).toBeGreaterThan(1);
    for (const call of answering) {
      expect(call.asked.filter((text: string) => text.includes(QUESTION))).toHaveLength(1);
    }
    expect(d.events('model-open', 'Q').filter(call => call.server !== 'one')).toHaveLength(recovers ? 1 : 0);
    expect(d.events('admitted-past').map(event => event.holder)).toEqual(recovers ? [] : [runId]);
    expect(await d.pendingSignals()).toEqual([]);
    expect(await d.storedCount(QUESTION)).toBe(1);
  }, 240_000);
});
