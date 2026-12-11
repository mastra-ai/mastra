import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, invalidRequest, textOf } from '../../test/support/turn.js';
import { compactionResult, SUMMARY } from './compaction.js';
import type { UnitDraft } from './contracts.js';
import { resourceIdOf } from './mirror.js';
import { HostModelError } from './model.js';
import { existingMemo } from './turn-state.js';

// The compaction hook against the plugin's real runtime and engine (LibSQL in a temp directory),
// registered with the turn driver on a fake OpenCode that stores the hook's result as a
// compaction row and rebuilds the next request from it the way OpenCode does.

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

/**
 * A managed session with a few finished exchanges below the observation threshold, then a new
 * request the model has not answered: the state OpenCode compacts in on an overflow.
 */
async function sessionWithRequest(h: Host, sessionID: string) {
  h.session(sessionID);
  for (let turn = 0; turn < 3; turn++) {
    h.user(sessionID, `Question ${turn}: ${filler(`ASK${turn}`, 400)}`);
    await h.context(sessionID);
    h.reply(sessionID, `Answer ${turn}: ${filler(`ANSWER${turn}`, 400)}`);
  }
  const request = h.user(sessionID, 'Now rename the date helper.');
  await h.context(sessionID);
  await h.runtime.engine(sessionID).settled({ threadId: sessionID });
  return request;
}

describe('compaction of a managed session', () => {
  it('observes what is pending and hands OpenCode a checkpoint that keeps the open request', async () => {
    const h = await start();
    const request = await sessionWithRequest(h, 'ses_c');

    const event = await h.compact('ses_c');

    const record = await h.runtime.engine('ses_c').getRecord('ses_c', resourceIdOf('ses_c'));
    expect(record?.activeObservations).toContain('Observer note');
    expect(event.result).toEqual({
      summary: SUMMARY,
      metadata: { 'mastra-om': { cursor: new Date(record!.lastObservedAt!).getTime() }, keepID: request },
    });

    // The next call, like the retry after an overflow, sees the checkpoint with the request in
    // its recent text and the observations in the system prompt; nothing is sent twice.
    const next = await h.context('ses_c');
    const texts = next.messages.map((message) => textOf(message));
    expect(texts.filter((text) => text.includes('Now rename the date helper.'))).toHaveLength(1);
    expect(texts.join('\n')).toContain('<recent-context>\n[User]: Now rename the date helper.');
    expect(texts.join('\n')).not.toContain('ASK0');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(invalidRequest(next.messages)).toEqual([]);
  });

  it('leaves the result unset and pauses memory when the Observer fails', async () => {
    const h = await start({ observer: () => new HostModelError('observer', 'Invalid API key', { status: 401 }) });
    await sessionWithRequest(h, 'ses_f');
    const before = h.calls.length;

    const event = await h.compact('ses_f');

    expect(event.result).toBeUndefined();
    expect(h.calls.length).toBeGreaterThan(before);
    expect(h.runtime.status.get('ses_f').lastError?.message).toContain('Memory is paused until');
    expect(h.runtime.status.recent('ses_f').at(-1)).toMatchObject({ kind: 'failure' });
    expect(existingMemo(h.runtime, 'ses_f')?.pausedUntil).toBeGreaterThan(Date.now());

    // While paused, another compaction makes no model call and still lets OpenCode summarise.
    const during = h.calls.length;
    const again = await h.compact('ses_f');
    expect(again.result).toBeUndefined();
    expect(h.calls.length).toBe(during);
  });

  it('makes no model call when everything is already observed', async () => {
    const h = await start();
    const request = await sessionWithRequest(h, 'ses_n');
    const first = await h.compact('ses_n', { store: false });
    expect(first.result).toBeDefined();
    const calls = h.calls.length;

    // The same history again, as from OpenCode's background precompute.
    const second = await h.compact('ses_n', { store: false });

    expect(h.calls.length).toBe(calls);
    expect(second.result).toEqual(first.result);
    expect(second.result?.metadata?.keepID).toBe(request);
  });

  it('leaves the compaction to OpenCode for a session memory does not manage', async () => {
    const h = await start();
    h.session('ses_parent');
    h.session('ses_child', 'ses_parent');
    h.user('ses_child', 'Look up the date helper.');
    await h.context('ses_child');

    const event = await h.compact('ses_child');

    expect(event.result).toBeUndefined();
    expect(h.calls).toEqual([]);
  });
});

describe('compactionResult', () => {
  /** A unit draft with only what the result reads. */
  const unit = (hostId: string, origin: UnitDraft['origin'], metadata?: Record<string, unknown>): UnitDraft => ({
    hostId,
    role: origin === 'assistant' ? 'assistant' : 'user',
    parts: [],
    hookIndexes: [],
    origin,
    ...(metadata === undefined ? {} : { metadata }),
  });

  it('carries the open request of an earlier checkpoint when no user message is in view', () => {
    const checkpoint = unit('msg_cp', 'checkpoint', {
      'mastra-om': { cursor: 1 },
      recent: '[User]: Old request\n\n[Assistant]: Old answer\n\n[User]: Rename the helper.\n[Assistant]: Renaming.',
    });
    const result = compactionResult([checkpoint, unit('msg_a', 'assistant')], 5);

    expect(result.summary).toContain('[User]: Rename the helper.\n[Assistant]: Renaming.');
    expect(result.summary).not.toContain('Old request');
    expect(result.metadata).toEqual({ 'mastra-om': { cursor: 5 }, keepID: 'msg_a' });
  });

  it('gives no keepID when only the checkpoint is in view, so OpenCode picks the kept range', () => {
    const result = compactionResult([unit('msg_cp', 'checkpoint', { recent: '[User]: Rename it.' })], 5);
    expect(result.metadata).toEqual({ 'mastra-om': { cursor: 5 } });
  });
});
