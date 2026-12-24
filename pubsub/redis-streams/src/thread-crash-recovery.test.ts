/**
 * A server dies while it holds a thread (COR-1713). Once nothing can continue the dead server's turn, the next turn
 * runs; where recovery is on, the next turn recovers the dead turn first and reads its reply. A turn that failed is
 * never replayed, and a message it took is not handed out again. Each server is its own process; see
 * `test-fixtures/thread-admission.servers.ts`.
 */
import { describe, expect, it } from 'vitest';
import { ENGINES, MEMORY, startDeployment, until } from '../test-fixtures/thread-admission.servers';
import type { Deployment, Engine, Server, ServerEvent } from '../test-fixtures/thread-admission.servers';

const LOOP = 'durable-agentic-loop';
const countIn = (stored: string[], role: string, text: string) =>
  stored.filter(entry => entry.startsWith(`${role}:`) && entry.includes(text)).length;

describe.concurrent.each(ENGINES)('%s: a turn that took a message and failed', engine => {
  // The broker refuses the failed turn's outcome. On evented that leaves its run named as the thread's run with nothing
  // left to clear it, and the next turn settles that run from what it committed. The default engines close the run in
  // its own process. On every engine the next turn runs and is not handed the message the failed turn took; on the
  // default engines a later boot's recovery does not run the failed turn again.
  it('does not keep the thread or replay the message (evented: with its outcome abandoned)', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner', { FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    const sent = await owner.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    d.release('first');
    await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');
    if (engine === 'evented') {
      await until(
        () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
        "the broker to refuse the failed turn's outcome",
      );
    }
    await d.claimLapsed(runId, 'the failed turn to give up its claim');
    if (engine === 'evented') {
      // The thread still names the failed turn's run, whose saved loop shows the failed step but never its end.
      expect(await d.threadRun()).toBe(runId);
      const snapshot = await d.workflows.loadWorkflowSnapshot({ workflowName: LOOP, runId });
      expect(snapshot?.status).toBe('running');
      expect((snapshot?.context as Record<string, { status?: string }>)['map-final-output']?.status).toBe('failed');
    }

    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 90_000);
    expect(done.error).toBeUndefined();
    expect(done.reply).toMatch(/^name-known:/);
    // Handed back, the message would be the next turn's new input and reach the model.
    expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
    expect(done.types).not.toContain('data-user-message');
    expect(await d.pendingSignals()).toEqual([]);
    if (engine === 'evented') return;

    // A boot with automatic recovery, after the next turn ended: the failed turn's run stays ended.
    const calls = d.events('model-open').length;
    const storedBefore = await d.storedTexts();
    const boot = await d.server('boot');
    const recovered = await boot.ask({ cmd: 'recover-active' }, 'recovered-active', 90_000);
    await d.claimLapsed(runId, 'any recovery of the failed turn to end');
    expect(await d.storedTexts()).toEqual(storedBefore);
    expect(recovered.runs).toEqual([]);
    expect(d.events('model-open').slice(calls)).toEqual([]);
    expect(await d.threadRun()).not.toBe(runId);

    // Recovering the failed turn by its id ends with an error and runs nothing.
    const again = await boot.ask({ cmd: 'recover', runId }, 'recovered', 90_000);
    expect(again.error).toBeDefined();
    expect(d.events('model-open').slice(calls)).toEqual([]);
    expect(await d.storedTexts()).toEqual(storedBefore);
    expect(await d.threadRun()).toBeNull();
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);

  // As above, but the turn fails inside the iteration that took the message, after that iteration's model call
  // committed it. The broker refuses only evented outcomes; the default engines end such a turn in its own process.
  it('does not replay the message when it fails inside the iteration that took it (evented: with its outcome abandoned)', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner', { FAIL_LOOKUP_RESULT: '1', FAIL_ROOT_FINISH: '1' });
    d.hold('L');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'look: the invoice' }, 'started');
    await d.opened('L');
    const sent = await owner.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent).toMatchObject({ accepted: { action: 'deliver', runId } });
    const ended = owner.next('done', 90_000);
    d.release('L');
    const failed = await ended;
    // On evented the refused outcome never reaches the caller's stream, which gives up on the run instead.
    expect(failed.error?.message).toMatch(engine === 'evented' ? /could not verify/ : /lookup result/);
    // The message cut the held request short, and the request that took it asked for `lookup`: the iteration's own
    // model step took it, not a drain after a finished first answer.
    expect(d.events('model-open', 'L').map(call => call.signal)).toEqual([false, true]);
    expect(d.events('model-close', 'L').map(call => call.aborted)).toEqual([true, false]);
    expect(failed.reply).not.toContain('looked');
    expect(await d.storedCount('looked')).toBe(0);
    await d.claimLapsed(runId, 'the failed turn to give up its claim');
    if (engine === 'evented') {
      expect(await d.threadRun()).toBe(runId);
      const loop = await d.workflows.loadWorkflowSnapshot({ workflowName: LOOP, runId });
      const iteration = (loop?.context as Record<string, any>)['durable-agentic-execution'];
      expect(loop?.status).toBe('running');
      expect(iteration?.status).toBe('failed');
      // The iteration ran under its own run id. Its failure carried its state to the loop, whose saved state lists the
      // message as taken; the iteration's own snapshot is gone.
      const nestedRunId = iteration?.metadata?.nestedRunId;
      expect(nestedRunId).toEqual(expect.any(String));
      expect(nestedRunId).not.toBe(runId);
      expect(
        await d.workflows.loadWorkflowSnapshot({ workflowName: 'durable-agentic-execution', runId: nestedRunId }),
      ).toBeNull();
      expect((loop?.value as { consumedSignalIds?: string[] })?.consumedSignalIds).toHaveLength(1);
    }

    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 90_000);
    expect(done.error).toBeUndefined();
    expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
    expect(done.types).not.toContain('data-user-message');
    expect(await d.pendingSignals()).toEqual([]);
  }, 180_000);
});

describe.concurrent('evented: a failed turn whose outcome the broker refused', () => {
  /** A turn that took a message and failed, with its outcome refused, so the thread still names its run. */
  const failedTurnLeftOnThread = async (d: Deployment) => {
    const owner = await d.server('owner', { FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    const sent = await owner.ask({ cmd: 'signal', text: 'SIGNAL_T: also add a note' }, 'signal');
    expect(sent.accepted?.action).toBe('deliver');
    d.release('first');
    await until(
      () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
      "the broker to refuse the failed turn's outcome",
    );
    await d.claimLapsed(runId, 'the failed turn to give up its claim');
    return { owner, runId };
  };

  // The turn retiring the failed one dies after it took over that run's claim and before the thread moved on. The
  // thread still names the failed run, whose saved state still lists the message it took, so the next turn retires it
  // as an ended run and is not handed that message.
  it('a turn that dies while it retires it leaves it for the next turn, which does not replay its message', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const { owner, runId } = await failedTurnLeftOnThread(d);
    // Its workers would refuse the outcomes of the turns below too.
    await owner.kill();
    const dying = await d.server('dying', { EXIT_BEFORE_ADMIT_PAST: '1' });
    dying.send({ cmd: 'stream', text: 'ask: what is my name?' });
    await until(() => dying.exited, 'the retiring turn to die', 90_000);
    expect(dying.all('exiting-before-admit-past').map(event => event.holder)).toEqual([runId]);
    expect(await d.threadRun()).toBe(runId);

    // The dead turn's claim on the failed run is never released, so this waits for it to lapse.
    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 150_000);
    expect(done.error).toBeUndefined();
    expect(done.reply).toMatch(/^name-known:/);
    expect(d.events('model-open', 'second').map(call => call.signal)).toEqual([false]);
    expect(done.types).not.toContain('data-user-message');
    expect(await d.pendingSignals()).toEqual([]);
    expect(await d.threadRun()).toBeNull();
  }, 240_000);

  // An agent whose store does not admit runs takes the thread lease and is not retired by anyone, so its turn with an
  // abandoned outcome stays the deployment's to recover, as it was before.
  it('of an agent whose turns take the thread lease is still recovered', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    d.takesThreadLease = true;
    const owner = await d.server('owner', { NOT_ADMITTED: '1', FAIL_REPLY_SAVE: '1', FAIL_ROOT_FINISH: '1' });
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await until(
      () => d.events('finish-refused').some(refused => refused.event === 'workflow.fail'),
      "the broker to refuse the failed turn's outcome",
    );
    await owner.kill();
    await d.claimLapsed(runId, 'the failed turn to give up its claim');
    const snapshot = await d.workflows.loadWorkflowSnapshot({ workflowName: LOOP, runId });
    expect(snapshot?.status).toBe('running');
    expect((snapshot?.context as Record<string, { status?: string }>)['map-final-output']?.status).toBe('failed');

    const boot = await d.server('boot', { NOT_ADMITTED: '1' });
    const recovered = await boot.ask({ cmd: 'recover-active' }, 'recovered-active', 90_000);
    expect(recovered.runs.map((run: { runId: string }) => run.runId)).toEqual([runId]);
    // The recovery saves the reply the failed turn could not, without calling the model again.
    await until(async () => (await d.storedCount('noted', 'assistant')) > 0, 'the recovered reply to be saved');
    expect(d.events('model-open', 'first')).toHaveLength(1);
  }, 180_000);
});

describe.concurrent('default-off: a server that dies during an approved call', () => {
  // Recovery is off, so nothing resumes the turn. A resumed approval stores its run as running (#27619); that must not
  // keep the thread once the dead server's claim on the run has lapsed.
  it('leaves the thread to the next turn once its claim lapsed, and the approved tool does not run again', async ctx => {
    const d = await startDeployment(ctx, 'default-off');
    const owner = await d.server('owner');
    const { runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked');
    d.hold('A-resumed');
    owner.send({ cmd: 'approve', runId });
    await d.opened('A-resumed');
    await owner.kill();

    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'direct: hello' }, 'done', 90_000);
    expect(done.error).toBeUndefined();
    expect(done.reply).toMatch(/^B aPaid=/);
    expect(next.all('model-open').map(call => call.who)).toEqual(['B']);
    expect(d.events('pay-executed')).toHaveLength(1);
    expect(await d.threadRun()).toBeNull();
  }, 180_000);
});

describe.concurrent('default-auto: a server that dies mid-reply', () => {
  // Recovery is on, so the dead turn is the deployment's to recover, not to retire. The survivor was up before the
  // turn started, so no boot of its saw the turn: a new turn on it must recover the dead turn itself once its claim
  // lapses, wait for it, and answer from its reply.
  it('a replica that was already up finishes that reply once, then answers the next turn from it', async ctx => {
    const d = await startDeployment(ctx, 'default-auto');
    const [owner, survivor] = await d.servers('owner', 'survivor');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    await owner.kill();
    // The owner's call took the hold when it opened. The release keeps the recovered call from waiting on a hold.
    d.release('first');

    const done = await survivor.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 120_000);
    expect(done.error).toBeUndefined();
    expect(done.runId).not.toBe(runId);
    expect(done.reply).toBe('name-known:true');
    // The dead turn's model call ran once more, on the survivor, to the end; the owner's never ended.
    expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'survivor']);
    const recovered = d.events('model-close', 'first');
    expect(recovered.map(call => [call.server, call.aborted])).toEqual([['survivor', false]]);
    const asked = d.events('model-open', 'second');
    expect(asked.map(call => call.noted)).toEqual([true]);
    expect(asked[0]!.at).toBeGreaterThan(recovered[0]!.at);
    const stored = await d.storedTexts();
    expect(countIn(stored, 'user', 'name: my name is Arthur')).toBe(1);
    expect(countIn(stored, 'assistant', 'noted')).toBe(1);
    expect(countIn(stored, 'user', 'ask: what is my name?')).toBe(1);
    const reply = stored.findIndex(text => text.startsWith('assistant:') && text.includes('noted'));
    const ask = stored.findIndex(text => text.startsWith('user:') && text.includes('ask: what is my name?'));
    expect(reply).toBeLessThan(ask);
  }, 180_000);

  // A run started before admission never named itself the thread's run, so the thread names none when its server dies.
  // A boot's recovery still continues it on that free thread.
  it('a turn whose run never named itself on the thread, as before admission, is still recovered at boot', async ctx => {
    const d = await startDeployment(ctx, 'default-auto');
    const owner = await d.server('owner');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    await owner.kill();
    d.release('first');
    await d.memory.closeSignalRun({ threadId: d.thread.threadId, runId, consumedIds: [] });
    expect(await d.threadRun()).toBeNull();
    await d.claimLapsed(runId, "the dead turn's claim to lapse");

    const boot = await d.server('boot');
    const recovered = await boot.ask({ cmd: 'recover-active' }, 'recovered-active', 90_000);
    expect(recovered.runs.map((run: { runId: string }) => run.runId)).toEqual([runId]);
    await until(async () => (await d.storedCount('noted', 'assistant')) > 0, 'the recovered reply to be saved');
    expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'boot']);
    expect(await d.storedCount('noted', 'assistant')).toBe(1);
  }, 180_000);
});

describe.concurrent('evented: a server that dies mid-reply', () => {
  /** `owner` runs a turn and is killed while its model call is open, after the turn's loop saved its checkpoint. */
  const killedMidReply = async (d: Deployment, owner: Server, holdNextCall = false) => {
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    const loop = await d.workflows.loadWorkflowSnapshot({ workflowName: LOOP, runId });
    expect(loop?.status).toBe('running');
    const claim = await d.workflows.getRunOwnership({ runId });
    expect(claim?.live).toBe(true);
    await owner.kill();
    // The owner's call took the hold when it opened. The release keeps any later call of that turn from waiting.
    if (holdNextCall) d.hold('first');
    else d.release('first');
    return { runId: runId as string, generation: claim!.generation };
  };

  // Recovery is off, so the stopped turn is continued only if the broker hands its step to another worker. The next
  // turn does not wait for that: once the dead server's claim lapses it takes the thread over. When the broker later
  // hands the step on, it reaches a run whose claim moved to a later generation, and writes nothing.
  it('a turn from another server runs once the dead claim has lapsed, and a step the broker hands on later writes nothing', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const { runId, generation } = await killedMidReply(d, await d.server('owner'));

    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 120_000);
    expect(done.error).toBeUndefined();
    expect(done.runId).not.toBe(runId);
    expect(done.reply).toBe('name-known:true');
    expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner']);
    expect(d.events('model-open', 'second').map(call => call.server)).toEqual(['next']);
    // Taken over through the stopped run's claim, at the next generation, which the new turn gave back.
    expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
    const claimBefore = await d.workflows.getRunOwnership({ runId });
    expect(claimBefore).toMatchObject({ generation: generation + 1, live: false });
    const storedBefore = await d.storedTexts();
    expect(countIn(storedBefore, 'user', 'name: my name is Arthur')).toBe(1);
    expect(countIn(storedBefore, 'user', 'ask: what is my name?')).toBe(1);
    expect(countIn(storedBefore, 'assistant', 'name-known:true')).toBe(1);
    expect(countIn(storedBefore, 'assistant', 'noted')).toBe(0);
    expect(await d.threadRun()).toBeNull();
    expect(await d.pendingSignals()).toEqual([]);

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
    expect(await d.workflows.getRunOwnership({ runId })).toEqual(claimBefore);
    expect(await d.threadRun()).toBeNull();
  }, 240_000);

  // With automatic recovery, the turn from another server recovers the stopped turn itself once its claim lapses,
  // waits for it, and answers from its reply. That server starts after the kill, so no worker of its ran the stopped
  // turn's step and no boot of its saw the turn.
  it("with recovery on, another server's turn recovers that reply first and reads it", async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const auto = { RECOVERY_AUTO: '1' };
    const { runId } = await killedMidReply(d, await d.server('owner', auto));
    const survivor = await d.server('survivor', auto);

    const done = await survivor.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 120_000);
    expect(done.error).toBeUndefined();
    expect(done.runId).not.toBe(runId);
    expect(done.reply).toBe('name-known:true');
    expect(d.events('model-open', 'first').map(call => call.server)).toEqual(['owner', 'survivor']);
    const recovered = d.events('model-close', 'first');
    expect(recovered.map(call => [call.server, call.aborted])).toEqual([['survivor', false]]);
    const asked = d.events('model-open', 'second');
    expect(asked.map(call => call.noted)).toEqual([true]);
    expect(asked[0]!.at).toBeGreaterThan(recovered[0]!.at);
    expect(d.events('admitted-past')).toEqual([]);
    const stored = await d.storedTexts();
    expect(countIn(stored, 'assistant', 'noted')).toBe(1);
    expect(countIn(stored, 'user', 'ask: what is my name?')).toBe(1);
  }, 180_000);

  it.for([['is about to be recovered', true] as const, ['is recovered', false] as const])(
    'with recovery on, a stop while that reply %s ends it, and the turn waiting for it runs',
    async ([, early], ctx) => {
      const d = await startDeployment(ctx, 'evented');
      const auto = { RECOVERY_AUTO: '1' };
      await killedMidReply(d, await d.server('owner', auto), true);
      const survivor = await d.server('survivor', auto);
      if (early) d.hold('recovery-claim');

      const waited = survivor.next('done', 60_000);
      survivor.send({ cmd: 'stream', text: 'ask: what is my name?' });
      const recovering = () =>
        early
          ? survivor.all('recovery-claim-held').length > 0
          : d.events('model-open', 'first').some(call => call.server === 'survivor');
      await until(recovering, 'the recovery', 60_000);
      const stopped = survivor.ask({ cmd: 'abort', ...d.thread }, 'abort');
      await until(() => survivor.all('aborting')[0], 'the stop to arrive');
      if (early) d.release('recovery-claim');
      expect(await stopped).toMatchObject({ aborted: true });

      const done = await waited;
      expect(done.error).toBeUndefined();
      expect(done.reply).toMatch(/^name-known:/);
      // A stop that lands before the reply is recovered can end it before it calls the model again.
      const recovered = d.events('model-close', 'first');
      expect(recovered.every(call => call.aborted)).toBe(true);
      if (!early) expect(recovered.map(call => call.server)).toEqual(['survivor']);
    },
    180_000,
  );

  // Turns started together on two servers both find the dead holder: one takes the thread over, the other waits for
  // that one and answers after it.
  it('two turns started together on two servers: one takes the thread over, the other waits and reads its reply', async ctx => {
    const d = await startDeployment(ctx, 'evented');
    const { runId } = await killedMidReply(d, await d.server('owner'));
    await d.claimLapsed(runId, "the dead turn's claim to lapse");
    const [b, c] = await d.servers('b', 'c');

    const done = [b.next('done', 150_000), c.next('done', 150_000)];
    b.send({ cmd: 'stream', text: 'ask: what is my name?' });
    c.send({ cmd: 'stream', text: 'queued: and now?' });
    const [second, third] = await Promise.all(done);

    expect([second.error, third.error]).toEqual([undefined, undefined]);
    expect(second.reply).toBe('name-known:true');
    expect(third.reply).toBe('queued answered');
    expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
    // One model call per turn, never two at once, the later one shown the earlier one's reply.
    const calls = d.events('model-open').filter(call => call.who !== 'first');
    expect(calls.map(call => call.who).sort()).toEqual(['Q', 'second']);
    expect(calls[1]!.at).toBeGreaterThan(d.events('model-close', calls[0]!.who)[0]!.at);
    const replyOf: Record<string, string> = { second: 'name-known:true', Q: 'queued answered' };
    expect(calls[1]!.replies).toEqual([replyOf[calls[0]!.who]]);
    const stored = await d.storedTexts();
    for (const text of ['name: my name is Arthur', 'ask: what is my name?', 'queued: and now?']) {
      expect(countIn(stored, 'user', text)).toBe(1);
    }
    expect(await d.threadRun()).toBeNull();
    expect(await d.pendingSignals()).toEqual([]);
  }, 240_000);
});

describe.concurrent.each(ENGINES)('%s: a dead server and the turns after it', engine => {
  // The turn's server dies mid-reply. While the run's claim is live something may still continue it, so a client on
  // another server is told nothing about its end; it is told after the claim lapsed. The next turn runs, and with
  // default-auto the dead turn's reply is recovered once and reaches the client.
  it("a client on another server is told nothing of the dead turn's end while its claim is live, and the thread moves on after", async ctx => {
    const ends = new Set(['finish', 'error', 'abort', 'thread-run-status']);
    const endsOf = (server: Server, runId: string) =>
      server.all('sub').filter(event => event.runId === runId && ends.has(event.part));
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    // Started once the turn's model call is open on the owner, so no step of the turn runs on it.
    const watcher = await d.server('watcher');
    const history = await watcher.ask({ cmd: 'subscribe' }, 'sub');
    expect(history).toMatchObject({ part: 'thread-history', activeRunId: runId });
    await owner.kill();
    // The owner's call took the hold when it opened. The release keeps a recovered call from waiting on a hold.
    d.release('first');

    let lastLiveAt = 0;
    await until(async () => {
      const readAt = Date.now();
      if (!(await d.workflows.getRunOwnership({ runId }))?.live) return true;
      lastLiveAt = readAt;
      return false;
    }, "the dead server's claim to lapse");
    expect(lastLiveAt).toBeGreaterThan(0);

    const done = await watcher.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 120_000);
    expect(done.error).toBeUndefined();
    expect(done.reply).toMatch(/^name-known:/);
    await until(() => endsOf(watcher, runId).length > 0, 'the dead turn to end for the client');
    expect(endsOf(watcher, runId)[0]!.at).toBeGreaterThan(lastLiveAt);
    expect(await d.storedCount('ask: what is my name?', 'user')).toBe(1);
    expect(await d.storedCount(done.reply, 'assistant')).toBe(1);
    if (engine !== 'default-auto') return;

    expect(await d.storedCount('noted', 'assistant')).toBe(1);
    await until(() => endsOf(watcher, runId).some(event => event.status === 'success'), 'the recovered turn to end');
    const recovered = watcher.all('sub').filter(event => event.runId === runId && event.part === 'text-delta');
    expect(recovered.map(event => event.text)).toEqual(['noted']);
  }, 240_000);

  // Google Cloud Pub/Sub has no leases. A server that dies there publishes no end either, so the waiting turn must find
  // out from the dead turn's claim.
  it('on a broker without leases, a turn waiting for a server that dies runs once its claim has lapsed', async ctx => {
    const d = await startDeployment(ctx, engine, { NO_LEASES: '1' });
    const owner = await d.server('owner');
    d.hold('first');
    owner.send({ cmd: 'stream', text: 'name: my name is Arthur' });
    await d.opened('first');
    // Started only now, so no worker of its ran a step of the turn, which would keep the turn's claim live.
    const waiter = await d.server('waiter');
    const done = waiter.next('done', 60_000);
    waiter.send({ cmd: 'stream', text: 'ask: what is my name?' });
    expect(await d.waitedOrWent('second')).toBe('waited');
    await owner.kill();
    d.release('first');

    const answered = await done;
    expect(answered.error).toBeUndefined();
    expect(answered.reply).toBe('name-known:true');
  }, 180_000);

  // The dead turn took a message, and its saved state no longer says which. The message goes to the next turn: shown
  // twice is better than lost, and either is better than a thread that never answers again.
  it('a turn runs past an ended turn whose taken messages cannot be told, and is handed them again', async ctx => {
    const d = await startDeployment(ctx, engine);
    const owner = await d.server('owner');
    d.hold('first');
    const { runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started');
    await d.opened('first');
    // The message cuts the held call short; the call that takes it is held in turn.
    d.hold('first');
    owner.send({ cmd: 'signal', text: 'SIGNAL_T: also add a note' });
    await until(() => d.events('model-open', 'first').some(call => call.signal), 'the turn to take the message');
    await owner.kill();
    const loop = { workflowName: LOOP, runId };
    const saved = await d.workflows.loadWorkflowSnapshot(loop);
    const input = { ...(saved?.context as any)?.input, agentId: 'support', signalsStored: true };
    await d.workflows.deleteWorkflowRunById({ ...loop, workflowName: 'durable-agentic-execution' });
    // Replaced rather than updated: the store keeps the state of a run it still has as running.
    await d.workflows.deleteWorkflowRunById(loop);
    await d.workflows.persistWorkflowSnapshot({
      ...loop,
      snapshot: { ...saved!, status: 'failed', value: undefined as any, context: { input } as any },
    });
    expect((await d.workflows.loadWorkflowSnapshot(loop))?.status).toBe('failed');

    const next = await d.server('next');
    const done = await next.ask({ cmd: 'stream', text: 'ask: what is my name?' }, 'done', 60_000);
    expect(done.error).toBeUndefined();
    expect(d.events('model-open', 'second').some(call => call.signal)).toBe(true);
    expect(await d.pendingSignals()).toEqual([]);
    expect(await d.threadRun()).toBeNull();
  }, 180_000);
});

// `support`'s server dies while a model call of its turn is open; `billing` then gets a turn on `survivor`.
describe.concurrent.each([
  ['default-off', {}],
  ['default-auto', {}],
  ['evented', {}],
  ['evented', { RECOVERY_AUTO: '1' }],
] as Array<[Engine, Record<string, string>]>)("%s %o: another agent's turn after a server died", (engine, env) => {
  const recovers = engine === 'default-auto' || 'RECOVERY_AUTO' in env;
  const billingAfterDeath = async (
    d: Deployment,
    survivorEnv: Record<string, string> = {},
  ): Promise<{ runId: string; done: ServerEvent }> => {
    const owner = await d.server('owner', env);
    let runId: string;
    if (engine === 'default-off') {
      // Without recovery the default engine saves a turn as running only once an approval resumed it (#27619).
      ({ runId } = await owner.ask({ cmd: 'park', text: 'pay: the invoice' }, 'parked'));
      d.hold('A-resumed');
      owner.send({ cmd: 'approve', runId });
      await d.opened('A-resumed');
    } else {
      d.hold('first');
      ({ runId } = await owner.ask({ cmd: 'stream', text: 'name: my name is Arthur' }, 'started'));
      await d.opened('first');
    }
    await owner.kill();
    d.release('first');
    const survivor = await d.server('survivor', { ...env, ...survivorEnv });
    const done = await survivor.ask({ cmd: 'stream', agent: 'billing', text: 'ask: what is my name?' }, 'done', 90_000);
    return { runId, done };
  };

  // A memory function needs the context of a request to its own agent, which the dead turn stored: the turn that
  // recovers it was sent to the other agent.
  it.for(['an instance', 'a function'])(
    'runs, after the dead turn where recovery is on (memory is %s)',
    async (memoryIs, ctx) => {
      const d = await startDeployment(ctx, engine, MEMORY[memoryIs]);
      const { runId, done } = await billingAfterDeath(d);
      expect(done.error).toBeUndefined();
      expect(done.runId).not.toBe(runId);
      expect(done.reply).toMatch(/^name-known:/);
      expect(d.events('model-open', 'second').map(call => call.noted)).toEqual([recovers]);
      expect(d.events('model-open', 'first').filter(call => call.server === 'survivor')).toHaveLength(recovers ? 1 : 0);
      expect(d.events('admitted-past').map(event => event.holder)).toEqual(recovers ? [] : [runId]);
      expect(d.events('pay-executed')).toHaveLength(engine === 'default-off' ? 1 : 0);
      expect(await d.threadRun()).toBeNull();
    },
    180_000,
  );

  if (!recovers) return;

  it("takes the thread over when the dead turn's agent is not registered on its server", async ctx => {
    const d = await startDeployment(ctx, engine);
    const { runId, done } = await billingAfterDeath(d, { ONLY_BILLING: '1' });
    expect(done.error).toBeUndefined();
    expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
  }, 180_000);

  it('waits and recovers the dead turn again when its first recovery met a storage outage', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { done } = await billingAfterDeath(d, { RECOVERY_CLAIM_ERROR: 'ECONNRESET' });
    expect(d.events('recovery-claim-failed')).toHaveLength(1);
    expect(done.error).toBeUndefined();
    expect(d.events('model-open', 'second').map(call => call.noted)).toEqual([true]);
    expect(d.events('admitted-past')).toEqual([]);
  }, 180_000);

  it('takes the thread over when the dead turn cannot be recovered', async ctx => {
    const d = await startDeployment(ctx, engine);
    const { runId, done } = await billingAfterDeath(d, { RECOVERY_CLAIM_ERROR: 'broken' });
    expect(d.events('recovery-claim-failed')).toHaveLength(1);
    expect(done.error).toBeUndefined();
    expect(d.events('admitted-past').map(event => event.holder)).toEqual([runId]);
  }, 180_000);
});
