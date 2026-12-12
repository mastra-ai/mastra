import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../__tests__/test-utils/history.js';
import type { Host, HostOptions } from '../../__tests__/test-utils/history.js';
import { filler, textOf } from '../../__tests__/test-utils/turn.js';
import { parseOptions } from '../../config.js';
import { FORK_COPIED, REVERT_ACTIVITY } from '../../texts.js';
import { FORK_KIND } from '../fork.js';
import { resourceIdOf } from '../mirror.js';
import { requestContextFor } from '../model.js';
import { commitRevert, stageRevert } from '../revert.js';
import { getRuntime } from '../runtime.js';
import { isPluginCheckpoint, REVERT_NOTE } from '../turn-engine.js';

// Idle, revert and fork on the real runtime and engine, with a fake OpenCode (test-utils/history.ts).

let host: Host | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

async function start(options: HostOptions = {}): Promise<Host> {
  host = await startHost(options);
  return host;
}

async function unitIds(h: Host, sessionID: string): Promise<string[]> {
  return (await h.units(sessionID)).map(unit => unit.id);
}

async function exchange(h: Host, sessionID: string, label: string, tokens = 300) {
  const user = h.user(sessionID, `${label}: ${filler(`${label}Q`, tokens)}`);
  await h.context(sessionID);
  const reply = h.reply(sessionID, `${label} done: ${filler(`${label}A`, tokens)}`);
  await h.idle(sessionID);
  return { user, reply };
}

async function observeAll(h: Host, sessionID: string): Promise<void> {
  const om = h.runtime.engine(sessionID);
  await om.settled({ threadId: sessionID });
  const messages = (await h.units(sessionID)).filter(unit => !isPluginCheckpoint(unit));
  await om.observe({
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    messages,
    force: true,
    requestContext: requestContextFor(sessionID),
  });
  expect((await h.record(sessionID))?.activeObservations).toBeTruthy();
}

function sentText(event: { messages: Parameters<typeof textOf>[0][] }): string {
  return event.messages.map(message => textOf(message)).join('\n');
}

describe('idle hook', () => {
  it('stores the final reply no context call saw, with the model that wrote it', async () => {
    const h = await start();
    h.session('ses_i');
    const { reply } = await exchange(h, 'ses_i', 'ONE');

    const stored = (await h.units('ses_i')).find(unit => unit.id === reply);
    expect(stored?.content.metadata).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet' });
    expect(JSON.stringify(stored?.content.parts)).toContain('ONE done');
  });
});

describe('revert', () => {
  it('keeps observations of reverted work and tells the model in the next request', async () => {
    const h = await start();
    h.session('ses_rb');
    const first = await exchange(h, 'ses_rb', 'FIRST');
    await exchange(h, 'ses_rb', 'SECOND');
    await observeAll(h, 'ses_rb');
    const observations = (await h.record('ses_rb'))?.activeObservations;

    await h.stageRevert('ses_rb', first.reply);
    await h.commitRevert('ses_rb', first.reply);

    expect(await unitIds(h, 'ses_rb')).toEqual([first.user]);
    expect((await h.record('ses_rb'))?.activeObservations).toBe(observations);
    expect(h.runtime.status.recent('ses_rb').at(-1)).toMatchObject({ kind: 'revert', text: REVERT_ACTIVITY });

    h.user('ses_rb', 'Start over from the first answer.');
    const next = await h.context('ses_rb');
    expect(sentText(next)).toContain(REVERT_NOTE);
    expect(h.violations).toEqual([]);
  });

  it('keeps the next prompt when its context call ran before the commit handler', async () => {
    const h = await start();
    h.session('ses_race');
    await exchange(h, 'ses_race', 'KEEP');
    const undone = await exchange(h, 'ses_race', 'UNDONE');
    await h.stageRevert('ses_race', undone.user);
    let prompt = '';

    await h.commitRevert('ses_race', undone.user, {
      between: async () => {
        prompt = h.user('ses_race', 'The prompt that committed the revert.');
        await h.context('ses_race');
      },
    });

    const ids = await unitIds(h, 'ses_race');
    expect(ids).toContain(prompt);
    expect(ids).not.toContain(undone.user);
    expect(ids).not.toContain(undone.reply);
    expect(h.runtime.session('ses_race').lastUserId).toBe(prompt);
    // The call inside the race still saw the undone units in the mirror; the invariant applies
    // once the handler removed them.
    const before = h.violations.length;
    h.reply('ses_race', 'Done differently.');
    await h.context('ses_race');
    expect(h.violations.slice(before)).toEqual([]);
  });

  it("leaves the session's engine and thresholds alone when another project handles it", async () => {
    const h = await start();
    h.session('ses_other');
    await exchange(h, 'ses_other', 'KEEP');
    const undone = await exchange(h, 'ses_other', 'UNDONE');
    const engine = h.runtime.engine('ses_other');
    const thresholds = h.runtime.session('ses_other').thresholds;
    // An existing runtime takes only `attach` from the factories, which revert never calls.
    const other = getRuntime(parseOptions({ recall: false, observation: { messageTokens: 90_000 } }), {} as never);

    await stageRevert(other, h.ctx, 'ses_other', undone.user);
    await commitRevert(other, h.ctx, 'ses_other', undone.user);

    expect(other.session('ses_other').thresholds).toEqual(thresholds);
    expect(other.engine('ses_other')).toBe(engine);
  });
});

describe('fork', () => {
  it('copies units and observations under the fork ids, and the fork keeps working', async () => {
    const h = await start();
    h.session('ses_p');
    await exchange(h, 'ses_p', 'EARLY');
    await observeAll(h, 'ses_p');
    await exchange(h, 'ses_p', 'LATE');
    const parent = await h.record('ses_p');

    const fork = await h.fork('ses_p', { notice: true });

    const copied = await h.units(fork);
    const rows = h.rows(fork);
    expect(copied.map(unit => unit.id).every(id => rows.some(row => row.id === id))).toBe(true);
    expect(copied.some(unit => unit.id.startsWith('msg_fork_notice'))).toBe(false);
    const copy = await h.record(fork);
    // Retrieval tags each observation group with the unit range it came from; the copy names the fork's ids.
    expect(parent?.activeObservations).toMatch(/range="msg_[^"]+:msg_[^"]+"/);
    const forkIds = new Map(h.rows('ses_p').map((row, index) => [row.id, rows[index]!.id]));
    let expected = parent!.activeObservations;
    for (const [from, to] of forkIds) expected = expected.replaceAll(from, to);
    expect(copy?.activeObservations).toBe(expected);
    expect(copy?.activeObservations).not.toBe(parent?.activeObservations);
    expect(copy?.lastObservedAt?.getTime()).toBe(parent?.lastObservedAt?.getTime());
    expect(copy?.observedMessageIds?.every(id => rows.some(row => row.id === id))).toBe(true);
    expect(h.storage.get(`session/${fork}`)).toMatchObject({ managed: true });
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: FORK_KIND, text: FORK_COPIED });

    h.user(fork, 'Continue in the fork.');
    const next = await h.context(fork);
    const text = sentText(next);
    expect(text).toContain('LATE');
    expect(text).not.toContain('EARLYQ');
    expect(next.system.map(part => part.text).join('\n')).toContain('Observer note');
    expect(h.violations).toEqual([]);
  });

  it('drops a buffered chunk that reaches past the fork point and remaps the one before it', async () => {
    const h = await start();
    h.session('ses_pk');
    const first = await exchange(h, 'ses_pk', 'FIRST');
    const second = await exchange(h, 'ses_pk', 'SECOND');
    const third = await exchange(h, 'ses_pk', 'THIRD');
    const parent = (await h.record('ses_pk'))!;
    const storage = h.runtime.engine('ses_pk').getStorage();
    const chunk = (ids: string[]) => ({
      cycleId: `cycle_${ids[0]}`,
      observations: `<observation-group range="${ids[0]}:${ids.at(-1)}">* noted</observation-group>`,
      tokenCount: 10,
      messageIds: ids,
      messageTokens: 600,
      lastObservedAt: new Date(),
    });
    await storage.updateBufferedObservations({ id: parent.id, chunk: chunk([first.user, first.reply]) });
    await storage.updateBufferedObservations({ id: parent.id, chunk: chunk([second.reply, third.user]) });

    const fork = await h.fork('ses_pk', { before: third.user });

    const copy = (await h.record(fork))!;
    const [forkFirstUser, forkFirstReply] = h.rows(fork).map(row => row.id);
    expect(copy.id).not.toBe(parent.id);
    expect(copy.bufferedObservationChunks?.map(kept => kept.messageIds)).toEqual([[forkFirstUser, forkFirstReply]]);
    expect(copy.bufferedObservationChunks?.[0]?.observations).toContain(`range="${forkFirstUser}:${forkFirstReply}"`);
  });

  it('keeps the kept range of a compaction made just before the fork', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_pc');
    for (const label of ['A', 'B', 'C', 'D']) await exchange(h, 'ses_pc', label, 1_200);
    h.user('ses_pc', 'Compact now.');
    await h.context('ses_pc');
    const compaction = await h.compact('ses_pc');
    expect(compaction.result?.metadata?.keepID).toBeDefined();

    const fork = await h.fork('ses_pc');

    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: FORK_KIND, text: FORK_COPIED });
    const local = (await h.units(fork)).filter(unit => unit.id.startsWith(`${fork}_`));
    const calls = [];
    h.user(fork, 'First request in the fork.');
    calls.push(await h.context(fork));
    h.reply(fork, 'Looking.', [{ name: 'read', output: 'file one' }]);
    calls.push(await h.context(fork));
    h.reply(fork, 'Still looking.', [{ name: 'read', output: 'file two' }]);
    calls.push(await h.context(fork));
    for (const [index, call] of calls.entries()) {
      expect(sentText(call), `call ${index}`).toContain('<conversation-checkpoint>');
      expect(call.system.map(part => part.text).join('\n'), `call ${index}`).toContain('Observer note');
    }
    expect(h.violations).toEqual([]);
    expect(local.length).toBeGreaterThan(0);
  });

  it('starts the fork empty when the observations go past the fork point and no checkpoint was copied', async () => {
    const h = await start();
    h.session('ses_p2');
    const first = await exchange(h, 'ses_p2', 'FIRST');
    await exchange(h, 'ses_p2', 'SECOND');
    await observeAll(h, 'ses_p2');

    const fork = await h.fork('ses_p2', { before: first.reply });

    expect(await h.units(fork)).toEqual([]);
    expect(await h.record(fork)).toBeNull();
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({
      kind: FORK_KIND,
      text: "Memory starts empty in this fork: the parent session's observations cover messages after the fork point.",
    });

    h.user(fork, 'Go on.');
    const next = await h.context(fork);
    expect(h.runtime.status.get(fork)).toMatchObject({ managed: true });
    expect(sentText(next)).toContain('FIRSTQ');
    expect(next.system).toHaveLength(1);
    expect(h.violations).toEqual([]);
  });
});
