import { afterEach, describe, expect, it } from 'vitest';
import { rowId, startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, invalidRequest, textOf } from '../../test/support/turn.js';
import { FORK_COPIED } from './fork.js';
import { resourceIdOf } from './mirror.js';
import { REVERT_ACTIVITY } from './revert.js';

// The idle hook, revert handling and the fork hook against the plugin's real runtime and engine
// (LibSQL in a temp directory), with the turn driver registered on a fake OpenCode that deletes
// rows on a revert commit and copies them under `<prefix>_<seq>` ids on a fork.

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

/** The session's OM record. */
async function record(h: Host, sessionID: string) {
  return h.runtime.engine(sessionID).getRecord(sessionID, resourceIdOf(sessionID));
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

/** Observes everything pending through a compaction catch-up whose result is discarded. */
async function observeAll(h: Host, sessionID: string): Promise<void> {
  await h.runtime.engine(sessionID).settled({ threadId: sessionID });
  const event = await h.compact(sessionID, { store: false });
  expect(event.result).toBeDefined();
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
    expect(next.messages.map((message) => textOf(message)).join('\n')).not.toContain('UNDONE');
    expect(invalidRequest(next.messages)).toEqual([]);
  });

  it('keeps observations of reverted work and records the revert', async () => {
    const h = await start();
    h.session('ses_rb');
    const first = await exchange(h, 'ses_rb', 'FIRST');
    await exchange(h, 'ses_rb', 'SECOND');
    await observeAll(h, 'ses_rb');
    const observations = (await record(h, 'ses_rb'))?.activeObservations;

    await h.stageRevert('ses_rb', first.reply);
    await h.commitRevert('ses_rb', first.reply);

    expect(await unitIds(h, 'ses_rb')).toEqual([first.user]);
    expect((await record(h, 'ses_rb'))?.activeObservations).toBe(observations);
    expect(h.runtime.status.recent('ses_rb').at(-1)).toMatchObject({ kind: 'revert', text: REVERT_ACTIVITY });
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

  it('keeps every message written after the revert in view when a chunk of undone work is activated', async () => {
    const h = await start();
    h.session('ses_rc');
    const undone = await exchange(h, 'ses_rc', 'UNDONE', 1_200);
    h.user('ses_rc', `More: ${filler('MORE', 1_200)}`);
    await h.context('ses_rc');
    await h.runtime.engine('ses_rc').settled({ threadId: 'ses_rc' });
    const chunks = (await record(h, 'ses_rc'))?.bufferedObservationChunks ?? [];
    expect(chunks.some((chunk) => chunk.messageIds.includes(undone.user))).toBe(true);

    await h.stageRevert('ses_rc', undone.user);
    await h.commitRevert('ses_rc', undone.user);
    expect(h.runtime.status.recent('ses_rc').at(-1)).toMatchObject({ kind: 'revert' });

    // Enough new history that the next step activates the stale chunk.
    const fresh = h.user('ses_rc', `New direction: ${filler('FRESH', 5_500)}`);
    const next = await h.context('ses_rc');
    const after = await record(h, 'ses_rc');
    expect(after?.activeObservations).toBeTruthy();
    expect(after!.lastObservedAt!.getTime()).toBeLessThan(
      new Date((await h.units('ses_rc')).find((unit) => unit.id === fresh)!.createdAt).getTime(),
    );
    expect(next.messages.some((message) => (message as { id?: string }).id === fresh)).toBe(true);
  });
});

describe('fork', () => {
  it('copies units and observations under the fork ids, and the fork keeps working', async () => {
    const h = await start();
    h.session('ses_p');
    await exchange(h, 'ses_p', 'EARLY');
    await observeAll(h, 'ses_p');
    await exchange(h, 'ses_p', 'LATE');
    const parent = await record(h, 'ses_p');

    const fork = await h.fork('ses_p', { notice: true });

    const copied = await h.units(fork);
    const rows = h.rows(fork);
    expect(copied.map((unit) => unit.id).every((id) => rows.some((row) => row.id === id))).toBe(true);
    expect(copied.some((unit) => unit.id.startsWith('msg_fork_notice'))).toBe(false);
    const copy = await record(h, fork);
    expect(copy?.activeObservations).toBe(parent?.activeObservations);
    expect(copy?.lastObservedAt?.getTime()).toBe(parent?.lastObservedAt?.getTime());
    expect(copy?.observedMessageIds?.every((id) => rows.some((row) => row.id === id))).toBe(true);
    expect(h.storage.get(`session/${fork}`)).toMatchObject({ managed: true });
    expect(h.runtime.status.recent(fork).at(-1)).toMatchObject({ text: FORK_COPIED });

    h.user(fork, 'Continue in the fork.');
    const next = await h.context(fork);
    const text = next.messages.map((message) => textOf(message)).join('\n');
    expect(text).toContain('LATE');
    expect(text).not.toContain('EARLYQ');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(invalidRequest(next.messages)).toEqual([]);
  });

  it('starts the fork without memory when the observations go past the fork point', async () => {
    const h = await start();
    h.session('ses_p2');
    const first = await exchange(h, 'ses_p2', 'FIRST');
    await exchange(h, 'ses_p2', 'SECOND');
    await observeAll(h, 'ses_p2');

    const fork = await h.fork('ses_p2', { before: first.reply });

    expect(await h.units(fork)).toEqual([]);
    expect(await record(h, fork)).toBeNull();
    expect(h.runtime.status.recent(fork).at(-1)?.text).toContain('observations go past the fork point');

    // The driver then decides as for a new session: a short fork is managed.
    h.user(fork, 'Go on.');
    await h.context(fork);
    expect(h.runtime.status.get(fork)).toMatchObject({ managed: true });
  });
});
