import { afterEach, describe, expect, it, vi } from 'vitest';
import { idsOf, rowId, startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, textOf } from '../../test/support/turn.js';
import { FORK_COPIED, FORK_COPIED_PAST, FORK_KIND } from './fork.js';
import { resourceIdOf } from './mirror.js';
import { requestContextFor } from './model.js';
import { REVERT_ACTIVITY } from './revert.js';
import { isPluginCheckpoint, REVERT_NOTE } from './turn-engine.js';

// The idle hook, revert handling and the fork hook against the plugin's real runtime and engine
// (LibSQL in a temp directory), with the turn driver registered on a fake OpenCode that deletes
// rows on a revert commit and copies them under `<prefix>_<seq>` ids on a fork. Every `context`
// call is checked against the driver's coverage invariant.

let host: Host | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

/** Starts a host for the test; closed afterwards. */
async function start(options: HostOptions = {}): Promise<Host> {
  host = await startHost(options);
  return host;
}

/** Ids of the session's stored units. */
async function unitIds(h: Host, sessionID: string): Promise<string[]> {
  return (await h.units(sessionID)).map((unit) => unit.id);
}

/** One exchange through the driver: the user row, a `context` call, the reply, the idle hook. */
async function exchange(h: Host, sessionID: string, label: string, tokens = 300) {
  const user = h.user(sessionID, `${label}: ${filler(`${label}Q`, tokens)}`);
  await h.context(sessionID);
  const reply = h.reply(sessionID, `${label} done: ${filler(`${label}A`, tokens)}`);
  await h.idle(sessionID);
  return { user, reply };
}

/** Observes every stored unit with one forced engine observation, as a blocking step would. */
async function observeAll(h: Host, sessionID: string): Promise<void> {
  const om = h.runtime.engine(sessionID);
  await om.settled({ threadId: sessionID });
  const messages = (await h.units(sessionID)).filter((unit) => !isPluginCheckpoint(unit));
  await om.observe({
    threadId: sessionID,
    resourceId: resourceIdOf(sessionID),
    messages,
    force: true,
    requestContext: requestContextFor(sessionID),
  });
  expect((await h.record(sessionID))?.activeObservations).toBeTruthy();
}

/**
 * A managed parent that compacted with its kept range unobserved, and a fork made right after it
 * that has sent one exchange.
 */
async function forkAfterCompaction(): Promise<{ h: Host; fork: string }> {
  const h = await start({ messageTokens: 40_000 });
  h.session('ses_fp');
  for (const label of ['A', 'B', 'C', 'D']) await exchange(h, 'ses_fp', label, 1_200);
  h.user('ses_fp', 'Compact now.');
  await h.context('ses_fp');
  expect((await h.compact('ses_fp')).result).toBeDefined();
  const fork = await h.fork('ses_fp');
  h.user(fork, 'First request in the fork.');
  await h.context(fork);
  h.reply(fork, 'Done in the fork.');
  await h.idle(fork);
  return { h, fork };
}

/** Every text the model reads in a request's messages, joined. */
function sentText(event: { messages: Parameters<typeof textOf>[0][] }): string {
  return event.messages.map((message) => textOf(message)).join('\n');
}

describe('idle hook', () => {
  it('stores the final reply no context call saw, with the model that wrote it', async () => {
    const h = await start();
    h.session('ses_i');
    const { reply } = await exchange(h, 'ses_i', 'ONE');

    const stored = (await h.units('ses_i')).find((unit) => unit.id === reply);
    expect(stored?.content.metadata).toMatchObject({ provider: 'anthropic', modelId: 'claude-sonnet' });
    expect(JSON.stringify(stored?.content.parts)).toContain('ONE done');
  });

  it('stores nothing for a session memory does not manage', async () => {
    const h = await start();
    h.session('ses_top');
    h.session('ses_sub', 'ses_top');
    await exchange(h, 'ses_sub', 'SUB');
    expect(await h.units('ses_sub')).toEqual([]);
  });
});

describe('revert', () => {
  it('removes reverted units after the cursor and the next request carries none of them', async () => {
    const h = await start();
    h.session('ses_r');
    await exchange(h, 'ses_r', 'OLD');
    await observeAll(h, 'ses_r');
    const undone = await exchange(h, 'ses_r', 'UNDONE');

    await h.stageRevert('ses_r', undone.user);
    await h.commitRevert('ses_r', undone.user);

    const ids = await unitIds(h, 'ses_r');
    expect(ids).not.toContain(undone.user);
    expect(ids).not.toContain(undone.reply);
    expect(h.runtime.status.recent('ses_r').some((entry) => entry.kind === 'revert')).toBe(false);

    h.user('ses_r', 'Try another way.');
    const next = await h.context('ses_r');
    expect(sentText(next)).not.toContain('UNDONE');
    expect(sentText(next)).not.toContain(REVERT_NOTE);
    expect(h.violations).toEqual([]);
  });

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

  it('removes a queued prompt whose id sorts before the boundary but which came after it', async () => {
    const h = await start();
    h.session('ses_q');
    await exchange(h, 'ses_q', 'KEEP');
    // The prompt got its id when it was queued, before the agent switch it is delivered after.
    const queuedId = rowId();
    const boundary = h.switchAgent('ses_q');
    h.user('ses_q', 'Queued prompt.', queuedId);
    await h.context('ses_q');
    expect(await unitIds(h, 'ses_q')).toContain(queuedId);

    await h.stageRevert('ses_q', boundary);
    await h.commitRevert('ses_q', boundary);

    expect(await unitIds(h, 'ses_q')).not.toContain(queuedId);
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

  it('notes a chunk of undone work that buffering finishes during the commit', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await start({ onObserve: () => gate });
    try {
      h.session('ses_rbuf');
      const undone = await exchange(h, 'ses_rbuf', 'UNDONE', 1_400);
      h.user('ses_rbuf', `More: ${filler('MORE', 400)}`);
      await h.context('ses_rbuf');
      // Background buffering of the undone units is held inside its Observer call.
      await vi.waitFor(() => expect(h.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 5_000 });
      expect((await h.record('ses_rbuf'))?.bufferedObservationChunks ?? []).toEqual([]);

      await h.stageRevert('ses_rbuf', undone.user);
      // The Observer call is released only once the commit waits for buffering, so the chunk is
      // written during the commit.
      const om = h.runtime.engine('ses_rbuf');
      const wait = om.waitForBuffering.bind(om);
      om.waitForBuffering = (...args) => {
        release();
        return wait(...args);
      };
      await h.commitRevert('ses_rbuf', undone.user);
      om.waitForBuffering = wait;

      const chunks = (await h.record('ses_rbuf'))?.bufferedObservationChunks ?? [];
      expect(chunks.some((chunk) => chunk.messageIds.includes(undone.user))).toBe(true);
      expect(h.runtime.status.recent('ses_rbuf').at(-1)).toMatchObject({ kind: 'revert' });
    } finally {
      release();
    }
  });

  it('notes the revert when buffering is still running after the wait', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const h = await start({ onObserve: () => gate });
    try {
      h.session('ses_rslow');
      const undone = await exchange(h, 'ses_rslow', 'UNDONE', 1_400);
      h.user('ses_rslow', `More: ${filler('MORE', 400)}`);
      await h.context('ses_rslow');
      await vi.waitFor(() => expect(h.calls.some((call) => call.role === 'observer')).toBe(true), { timeout: 5_000 });
      await h.stageRevert('ses_rslow', undone.user);

      await h.commitRevert('ses_rslow', undone.user, { bufferingWaitMs: 50 });

      expect((await h.record('ses_rslow'))?.bufferedObservationChunks ?? []).toEqual([]);
      expect(h.runtime.status.recent('ses_rslow').at(-1)).toMatchObject({ kind: 'revert', text: REVERT_ACTIVITY });
    } finally {
      release();
      await h.runtime.engine('ses_rslow').settled({ threadId: 'ses_rslow' });
    }
  });

  it('keeps every message written after the revert in view when a chunk of undone work is activated', async () => {
    const h = await start();
    h.session('ses_rc');
    const undone = await exchange(h, 'ses_rc', 'UNDONE', 1_200);
    h.user('ses_rc', `More: ${filler('MORE', 1_200)}`);
    await h.context('ses_rc');
    await h.runtime.engine('ses_rc').settled({ threadId: 'ses_rc' });
    const chunks = (await h.record('ses_rc'))?.bufferedObservationChunks ?? [];
    expect(chunks.some((chunk) => chunk.messageIds.includes(undone.user))).toBe(true);

    await h.stageRevert('ses_rc', undone.user);
    await h.commitRevert('ses_rc', undone.user);
    expect(h.runtime.status.recent('ses_rc').at(-1)).toMatchObject({ kind: 'revert' });

    // Enough new history that the next step activates the stale chunk.
    const fresh = h.user('ses_rc', `New direction: ${filler('FRESH', 5_500)}`);
    const next = await h.context('ses_rc');
    const after = await h.record('ses_rc');
    expect(after?.activeObservations).toBeTruthy();
    const stored = (await h.units('ses_rc')).find((unit) => unit.id === fresh)!;
    expect(after!.lastObservedAt!.getTime()).toBeLessThan(new Date(stored.createdAt).getTime());
    expect(idsOf(next.messages)).toContain(fresh);
    expect(h.violations).toEqual([]);
  });

  it('falls back to id order for a commit after the staged revert was cleared, and with nothing staged', async () => {
    const h = await start();
    h.session('ses_rx');
    const first = await exchange(h, 'ses_rx', 'FIRST');
    const second = await exchange(h, 'ses_rx', 'SECOND');
    await h.stageRevert('ses_rx', first.user);
    await h.clearRevert('ses_rx');

    await h.commitRevert('ses_rx', second.user);
    expect(await unitIds(h, 'ses_rx')).toEqual([first.user, first.reply]);

    await h.commitRevert('ses_rx', first.reply);
    expect(await unitIds(h, 'ses_rx')).toEqual([first.user]);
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
    expect(copied.map((unit) => unit.id).every((id) => rows.some((row) => row.id === id))).toBe(true);
    expect(copied.some((unit) => unit.id.startsWith('msg_fork_notice'))).toBe(false);
    const copy = await h.record(fork);
    expect(copy?.activeObservations).toBe(parent?.activeObservations);
    expect(copy?.lastObservedAt?.getTime()).toBe(parent?.lastObservedAt?.getTime());
    expect(copy?.observedMessageIds?.every((id) => rows.some((row) => row.id === id))).toBe(true);
    expect(h.storage.get(`session/${fork}`)).toMatchObject({ managed: true });
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: FORK_KIND, text: FORK_COPIED });

    h.user(fork, 'Continue in the fork.');
    const next = await h.context(fork);
    const text = sentText(next);
    expect(text).toContain('LATE');
    expect(text).not.toContain('EARLYQ');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(h.violations).toEqual([]);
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
    // The parent's kept units have copies of their own in the fork, unobserved.
    const local = (await h.units(fork)).filter((unit) => unit.id.startsWith(`${fork}:`));
    const calls = [];
    h.user(fork, 'First request in the fork.');
    calls.push(await h.context(fork));
    h.reply(fork, 'Looking.', [{ name: 'read', output: 'file one' }]);
    calls.push(await h.context(fork));
    h.reply(fork, 'Still looking.', [{ name: 'read', output: 'file two' }]);
    calls.push(await h.context(fork));
    for (const [index, call] of calls.entries()) {
      // The checkpoint stays while its kept units are unobserved; the support's checkpoint rule
      // checks that each of them is in its text.
      expect(sentText(call), `call ${index}`).toContain('<conversation-checkpoint>');
      expect(call.system.map((part) => part.text).join('\n'), `call ${index}`).toContain('Observer note');
    }
    expect(h.violations).toEqual([]);
    expect(local.length).toBeGreaterThan(0);
  });

  it('copies a kept unit the compaction hook saw first, for a fork made during a tool loop', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_loop');
    h.user('ses_loop', 'Map the parser modules.');
    await h.context('ses_loop');
    for (let step = 0; step < 5; step++) {
      h.reply('ses_loop', `Step ${step}.`, [{ name: 'read', output: filler(`LOOP${step}OUT`, 1_500) }]);
      await h.context('ses_loop');
    }
    // The last step's row is first seen inside the hook, after OpenCode wrote the compaction row.
    const last = h.reply('ses_loop', 'Step 5.', [{ name: 'read', output: filler('LOOP5OUT', 1_500) }]);
    const compaction = await h.compact('ses_loop');
    const keepID = compaction.result?.metadata?.keepID as string;
    const parent = await h.units('ses_loop');
    const kept = parent.slice(parent.findIndex((unit) => unit.id === keepID)).map((unit) => unit.id);
    expect(kept).toContain(last);

    const fork = await h.fork('ses_loop');

    const copies = new Set((await h.units(fork)).map((unit) => unit.id));
    for (const id of kept) expect(copies.has(`${fork}:${id}`), id).toBe(true);
    h.user(fork, 'Continue in the fork.');
    const calls = [await h.context(fork)];
    h.reply(fork, 'Looking.', [{ name: 'read', output: 'file one' }]);
    calls.push(await h.context(fork));
    h.reply(fork, 'Still looking.', [{ name: 'read', output: 'file two' }]);
    calls.push(await h.context(fork));
    for (const [index, call] of calls.entries()) {
      expect(sentText(call), `call ${index}`).toContain('<conversation-checkpoint>');
    }
    expect(h.violations).toEqual([]);
  });

  it('keeps the stand-ins on a revert in the fork to a point after its checkpoint', async () => {
    const { h, fork } = await forkAfterCompaction();
    const boundary = h.switchAgent(fork);
    h.user(fork, 'UNDONE request in the fork.');
    await h.context(fork);
    const standIns = (await h.units(fork)).filter((unit) => unit.id.startsWith(`${fork}:`)).map((unit) => unit.id);
    expect(standIns.length).toBeGreaterThan(0);

    await h.commitRevert(fork, boundary);

    const ids = await unitIds(h, fork);
    for (const id of standIns) expect(ids).toContain(id);
    h.user(fork, 'Another way.');
    const next = await h.context(fork);
    expect(sentText(next)).toContain('<conversation-checkpoint>');
    expect(sentText(next)).not.toContain('UNDONE');
    expect(sentText(next)).not.toContain(REVERT_NOTE);
    expect(h.violations).toEqual([]);
  });

  it('removes the stand-ins and notes the revert on a revert in the fork to a point before its checkpoint', async () => {
    const { h, fork } = await forkAfterCompaction();
    // The fork's copy of the request that preceded the compaction row.
    const rows = h.rows(fork);
    const before = rows[rows.findIndex((row) => row.type === 'compaction') - 1]!;

    await h.commitRevert(fork, before.id);

    expect((await unitIds(h, fork)).some((id) => id.startsWith(`${fork}:`))).toBe(false);
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: 'revert', text: REVERT_ACTIVITY });
    h.user(fork, 'Start again from here.');
    const next = await h.context(fork);
    expect(sentText(next)).not.toContain('<conversation-checkpoint>');
    expect(sentText(next)).toContain(REVERT_NOTE);
  });

  it('removes the stand-ins of a deleted checkpoint when an older plugin checkpoint stays', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_two');
    for (const label of ['A', 'B']) await exchange(h, 'ses_two', label, 1_200);
    h.user('ses_two', 'Compact once.');
    await h.context('ses_two');
    expect((await h.compact('ses_two')).result).toBeDefined();
    // Small enough that no buffered chunk covers these before the second compaction.
    for (const label of ['D', 'E']) await exchange(h, 'ses_two', label, 600);
    h.user('ses_two', 'Compact twice.');
    await h.context('ses_two');
    expect((await h.compact('ses_two')).result).toBeDefined();
    const fork = await h.fork('ses_two');
    h.user(fork, 'First request in the fork.');
    await h.context(fork);
    h.reply(fork, 'Done in the fork.');
    await h.idle(fork);
    expect((await unitIds(h, fork)).some((id) => id.startsWith(`${fork}:`))).toBe(true);

    // Back to just before the newer checkpoint: it goes, the older one stays.
    const rows = h.rows(fork);
    await h.commitRevert(fork, rows[rows.findLastIndex((row) => row.type === 'compaction') - 1]!.id);

    expect((await unitIds(h, fork)).some((id) => id.startsWith(`${fork}:`))).toBe(false);
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: 'revert', text: REVERT_ACTIVITY });
    h.user(fork, 'Start again from here.');
    const next = await h.context(fork);
    expect(sentText(next)).toContain(REVERT_NOTE);
    // Each message is stored once, so the Observer reads it once.
    const texts = (await h.units(fork)).map((unit) => JSON.stringify(unit.content.parts.filter((part) => part.type === 'text')));
    expect(new Set(texts).size).toBe(texts.length);
  });

  it('bounds the stand-ins by the older of two checkpoints that share a cursor', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_tie');
    for (const label of ['A', 'B']) await exchange(h, 'ses_tie', label, 1_200);
    h.user('ses_tie', 'Compact once.');
    await h.context('ses_tie');
    const first = await h.compact('ses_tie');
    const middle = await exchange(h, 'ses_tie', 'MIDDLE', 600);
    const late = await exchange(h, 'ses_tie', 'LATE', 600);
    // A second plugin checkpoint written while nothing was observed: the same cursor.
    h.opencodeCompaction('ses_tie', first.result!.summary, { 'mastra-om': first.result!.metadata!['mastra-om'] });
    h.user('ses_tie', 'After the second checkpoint.');
    await h.context('ses_tie');

    // The fork point lies between the two, before the parent's latest compaction: no row mapping.
    const fork = await h.fork('ses_tie', { before: middle.reply });

    const ids = await unitIds(h, fork);
    for (const id of [middle.reply, late.user, late.reply]) expect(ids).not.toContain(`${fork}:${id}`);
  });

  it('copies every kept unit when the parent has no stored copy of the checkpoint and the rows cannot be mapped', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_bare');
    h.user('ses_bare', 'Map the parser modules.');
    await h.context('ses_bare');
    for (let step = 0; step < 5; step++) {
      h.reply('ses_bare', `Step ${step}.`, [{ name: 'read', output: filler(`BARE${step}OUT`, 1_500) }]);
      await h.context('ses_bare');
    }
    // The last step is first seen inside the hook, after the compaction row was written.
    h.reply('ses_bare', 'Step 5.', [{ name: 'read', output: filler('BARE5OUT', 1_500) }]);
    const compaction = await h.compact('ses_bare');
    const parent = await h.units('ses_bare');
    const keepID = compaction.result?.metadata?.keepID as string;
    const kept = parent.slice(parent.findIndex((unit) => unit.id === keepID)).map((unit) => unit.id);
    // No call shows the checkpoint to the parent, and OpenCode compacts again on its own.
    const between = h.user('ses_bare', 'A request after the checkpoint.');
    h.reply('ses_bare', 'An answer after the checkpoint.');
    h.opencodeCompaction('ses_bare', 'OPENCODE: a later summary.');

    const fork = await h.fork('ses_bare', { before: between });

    const ids = new Set(await unitIds(h, fork));
    for (const id of kept) expect(ids.has(`${fork}:${id}`), id).toBe(true);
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

    // The driver decides as for a new session: managed, the fork's message raw, no observations.
    h.user(fork, 'Go on.');
    const next = await h.context(fork);
    expect(h.runtime.status.get(fork)).toMatchObject({ managed: true });
    expect(sentText(next)).toContain('FIRSTQ');
    expect(next.system).toHaveLength(1);
    expect(h.violations).toEqual([]);
  });

  it('copies the record with the revert note when a plugin checkpoint was copied past the observations', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_p3');
    for (const label of ['A', 'B', 'C', 'D']) await exchange(h, 'ses_p3', label, 1_200);
    h.user('ses_p3', 'Compact now.');
    await h.context('ses_p3');
    expect((await h.compact('ses_p3')).result).toBeDefined();
    const after = await exchange(h, 'ses_p3', 'AFTER');
    await observeAll(h, 'ses_p3');

    const fork = await h.fork('ses_p3', { before: after.user });

    expect(await h.record(fork)).not.toBeNull();
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: FORK_KIND, text: FORK_COPIED_PAST });
    h.user(fork, 'Continue from the checkpoint.');
    const next = await h.context(fork);
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(sentText(next)).toContain(REVERT_NOTE);
    expect(sentText(next)).toContain('<conversation-checkpoint>');
    expect(h.violations).toEqual([]);
  });

  it('starts the fork empty when it begins before the parent session compacted', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_p4');
    const first = await exchange(h, 'ses_p4', 'FIRST', 1_500);
    for (const label of ['B', 'C', 'D']) await exchange(h, 'ses_p4', label, 1_500);
    h.user('ses_p4', 'Compact now.');
    await h.context('ses_p4');
    expect((await h.compact('ses_p4')).result).toBeDefined();

    const fork = await h.fork('ses_p4', { before: first.reply });

    expect(await h.record(fork)).toBeNull();
    expect(h.runtime.status.recent(fork).at(-1)?.text).toBe(
      "Memory starts empty in this fork: the fork point is older than the parent session's latest compaction.",
    );
    h.user(fork, 'Go on.');
    const next = await h.context(fork);
    expect(sentText(next)).toContain('FIRSTQ');
    expect(h.violations).toEqual([]);
  });

  it('copies the record with the revert note when the fork begins before a later compaction but holds an earlier plugin checkpoint', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_p5');
    for (const label of ['A', 'B', 'C', 'D']) await exchange(h, 'ses_p5', label, 1_200);
    h.user('ses_p5', 'Compact once.');
    await h.context('ses_p5');
    expect((await h.compact('ses_p5')).result).toBeDefined();
    const middle = await exchange(h, 'ses_p5', 'MIDDLE', 1_200);
    for (const label of ['E', 'F', 'G']) await exchange(h, 'ses_p5', label, 1_200);
    h.user('ses_p5', 'Compact twice.');
    await h.context('ses_p5');
    expect((await h.compact('ses_p5')).result).toBeDefined();

    const fork = await h.fork('ses_p5', { before: middle.reply });

    expect(await h.record(fork)).not.toBeNull();
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ kind: FORK_KIND, text: FORK_COPIED_PAST });
    h.user(fork, 'Continue from the first checkpoint.');
    const next = await h.context(fork);
    expect(sentText(next)).toContain(REVERT_NOTE);
    expect(sentText(next)).toContain('MIDDLEQ');
    expect(h.violations).toEqual([]);
  });

  it('leaves a fork of a session memory does not manage alone', async () => {
    const h = await start();
    h.session('ses_top');
    h.session('ses_sub', 'ses_top');
    await exchange(h, 'ses_sub', 'SUB');

    const fork = await h.fork('ses_sub');

    expect(await h.units(fork)).toEqual([]);
    expect(h.runtime.status.recent(fork)).toEqual([]);
  });
});
