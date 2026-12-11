import { TokenCounter } from '@mastra/memory/processors';
import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../test/support/history.js';
import type { Host, HostOptions } from '../../test/support/history.js';
import { filler, textOf } from '../../test/support/turn.js';
import {
  compactionResult,
  KEEP_TOKENS,
  keptRange,
  REQUEST_CUT,
  REQUEST_LINE,
  SUMMARY_ALONE,
  SUMMARY_KEPT,
} from './compaction.js';
import type { MastraDBMessage, UnitDraft } from './contracts.js';
import { HostModelError } from './model.js';
import { existingMemo } from './turn-state.js';

// The compaction hook against the plugin's real runtime and engine (LibSQL in a temp directory),
// registered with the turn driver on a fake OpenCode that stores the hook's result as a
// compaction row and rebuilds the next request from it the way OpenCode does. Every `context`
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

const counter = new TokenCounter();

/** Every text the model reads in a request's messages, joined. */
function sentText(event: { messages: Parameters<typeof textOf>[0][] }): string {
  return event.messages.map((message) => textOf(message)).join('\n');
}

/** How often `needle` occurs in `text`. */
function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

/** The recent text of the session's newest checkpoint, as OpenCode rebuilds it. */
function recentOf(h: Host, sessionID: string): string {
  const checkpoint = h.history(sessionID)[0];
  return checkpoint?.type === 'compaction' && typeof checkpoint.metadata?.recent === 'string' ? checkpoint.metadata.recent : '';
}

/**
 * A managed session with three finished exchanges of about 1,400 tokens each, then a new request
 * the model has not answered: the state OpenCode compacts in on an overflow.
 */
async function sessionWithRequest(h: Host, sessionID: string, request = 'Now rename the date helper.') {
  h.session(sessionID);
  for (let turn = 0; turn < 3; turn++) {
    h.user(sessionID, `Question ${turn}: ${filler(`ASK${turn}`, 700)}`);
    await h.context(sessionID);
    h.reply(sessionID, `Answer ${turn}: ${filler(`ANSWER${turn}`, 700)}`);
  }
  const id = h.user(sessionID, request);
  await h.context(sessionID);
  await h.runtime.engine(sessionID).settled({ threadId: sessionID });
  return id;
}

/** A user request followed by `steps` tool steps whose outputs are about `tokens` tokens each. */
async function toolLoop(h: Host, sessionID: string, label: string, steps: number, tokens = 1_500) {
  for (let step = 0; step < steps; step++) {
    h.reply(sessionID, `${label} step ${step}.`, [{ name: 'read', output: filler(`${label}${step}OUT`, tokens) }]);
    await h.context(sessionID);
  }
  await h.runtime.engine(sessionID).settled({ threadId: sessionID });
}

describe('compaction of a managed session', () => {
  it('observes what lies before the kept range and keeps the newest messages as text', async () => {
    const h = await start();
    const request = await sessionWithRequest(h, 'ses_c');

    const event = await h.compact('ses_c');

    const record = await h.record('ses_c');
    expect(record?.activeObservations).toContain('Observer note');
    expect(h.calls.some((call) => call.prompt.includes('ASK0'))).toBe(true);
    expect(event.result?.summary).toBe(SUMMARY_KEPT);
    expect(event.result?.metadata).toMatchObject({
      'mastra-om': { cursor: record!.lastObservedAt!.getTime(), request: 'Now rename the date helper.' },
    });
    expect(h.rows('ses_c').some((row) => row.id === event.result?.metadata?.keepID)).toBe(true);
    expect(event.result?.metadata?.keepID).not.toBe(request);

    // Like the retry after an overflow: the checkpoint with the request in its recent text, the
    // observations in the system prompt, and each unit once.
    const next = await h.context('ses_c');
    expect(count(sentText(next), 'Now rename the date helper.')).toBe(1);
    expect(sentText(next)).not.toContain('ASK0');
    expect(next.system.map((part) => part.text).join('\n')).toContain('Observer note');
    expect(h.violations).toEqual([]);
  });

  it('keeps a small tail of a long tool loop and carries the request in the summary', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_loop');
    h.user('ses_loop', 'Map every module of the parser.');
    await h.context('ses_loop');
    await toolLoop(h, 'ses_loop', 'LOOP', 10);

    const event = await h.compact('ses_loop');

    expect(event.result?.summary).toBe(`${SUMMARY_KEPT}\n\n${REQUEST_LINE}\nMap every module of the parser.`);
    const recent = recentOf(h, 'ses_loop');
    expect(recent).toContain('LOOP9OUT');
    expect(recent).not.toContain('LOOP0OUT');
    expect(counter.countString(recent)).toBeLessThanOrEqual(KEEP_TOKENS);

    // The retry after an overflow sees only the checkpoint and the continuation: small, with the
    // request once and no step twice.
    const retry = await h.context('ses_loop');
    const text = sentText(retry);
    expect(count(text, 'Map every module of the parser.')).toBe(1);
    expect(count(text, 'LOOP9OUT ')).toBeGreaterThan(0);
    expect(counter.countString(text)).toBeLessThan(KEEP_TOKENS + 2_000);
    expect(h.violations).toEqual([]);
  });

  it('keeps the request through two and three compactions within one turn', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_many');
    h.user('ses_many', 'Port the scheduler to the new clock.');
    await h.context('ses_many');
    for (const round of ['ONE', 'TWO', 'THREE']) {
      await toolLoop(h, 'ses_many', round, 6);
      const event = await h.compact('ses_many');
      expect(event.result?.summary, round).toContain(`${REQUEST_LINE}\nPort the scheduler to the new clock.`);
      expect(event.result?.metadata?.['mastra-om']).toMatchObject({ request: 'Port the scheduler to the new clock.' });
      const next = await h.context('ses_many');
      expect(count(sentText(next), 'Port the scheduler to the new clock.'), round).toBe(1);
    }
    expect(h.violations).toEqual([]);
  });

  it('does no model work for a background precompute and leaves the result to OpenCode', async () => {
    const h = await start();
    await sessionWithRequest(h, 'ses_pre');
    const reply = h.reply('ses_pre', `Answer 3: ${filler('ANSWER3', 700)}`);
    const calls = h.calls.length;

    const event = await h.compact('ses_pre', { cut: reply, store: false });

    expect(event.result).toBeUndefined();
    expect(h.calls.length).toBe(calls);
    // The rows the precompute showed are in the mirror, so OpenCode's own checkpoint loses nothing.
    const stored = new Set((await h.units('ses_pre')).map((unit) => unit.id));
    expect(h.rows('ses_pre').filter((row) => row.id !== reply).every((row) => stored.has(row.id))).toBe(true);
  });

  it('leaves the result unset and pauses memory when the Observer fails', async () => {
    const h = await start({ observer: () => new HostModelError('observer', 'Invalid API key', { status: 401 }) });
    await sessionWithRequest(h, 'ses_f');
    const before = h.calls.length;

    const event = await h.compact('ses_f');

    expect(event.result).toBeUndefined();
    expect(h.calls.length).toBeGreaterThan(before);
    expect(h.runtime.status.get('ses_f').lastError?.message).toContain('Memory is paused until');
    const failures = h.runtime.status.recent('ses_f').filter((entry) => entry.kind === 'failure');
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every((entry) => entry.role === 'observer')).toBe(true);
    expect(existingMemo(h.runtime, 'ses_f')?.pausedUntil).toBeGreaterThan(Date.now());

    // While paused, another compaction makes no model call and adds no entry.
    const during = h.calls.length;
    const entries = h.runtime.status.recent('ses_f').length;
    const again = await h.compact('ses_f');
    expect(again.result).toBeUndefined();
    expect(h.calls.length).toBe(during);
    expect(h.runtime.status.recent('ses_f')).toHaveLength(entries);
  });

  it('gives up quietly when the session is interrupted during the catch-up', async () => {
    let h!: Host;
    let compacting = false;
    // Thresholds high enough that nothing is buffered first, so the catch-up calls the Observer.
    h = await start({
      messageTokens: 40_000,
      onObserve: () => {
        if (!compacting) return;
        const state = h.runtime.session('ses_abort');
        state.abort.abort();
        state.abort = new AbortController();
      },
    });
    await sessionWithRequest(h, 'ses_abort');

    compacting = true;
    const event = await h.compact('ses_abort');

    expect(h.calls.some((call) => call.role === 'observer')).toBe(true);
    expect(event.result).toBeUndefined();
    expect(h.runtime.status.get('ses_abort').lastError).toBeUndefined();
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

  it('starts the kept range after the units activation covered', async () => {
    // Buffering every 1,000 tokens leaves chunks the catch-up activates.
    const h = await start();
    h.session('ses_act');
    h.user('ses_act', 'Sort out the imports.');
    await h.context('ses_act');
    await toolLoop(h, 'ses_act', 'ACT', 4, 800);
    expect((await h.record('ses_act'))?.bufferedObservationChunks?.length ?? 0).toBeGreaterThan(0);

    const event = await h.compact('ses_act');

    const keepID = event.result?.metadata?.keepID as string;
    const record = await h.record('ses_act');
    const units = await h.units('ses_act');
    const kept = units.slice(units.findIndex((unit) => unit.id === keepID));
    const covered = h.runtime.engine('ses_act').getUnobservedMessages(kept, record!);
    // Every kept unit but the newest, which stays visible for the next step, is unobserved.
    expect(kept.slice(0, -1).every((unit) => covered.some((other) => other.id === unit.id))).toBe(true);
    await h.context('ses_act');
    expect(h.violations).toEqual([]);
  });

  it('observes an oversized newest unit and still keeps it visible', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_big');
    h.user('ses_big', 'Read the generated schema.');
    await h.context('ses_big');
    await toolLoop(h, 'ses_big', 'SMALL', 2, 500);
    const big = h.reply('ses_big', 'Reading the schema.', [{ name: 'read', output: `${filler('SCHEMA', 6_000)} SCHEMAEND` }]);
    await h.context('ses_big');

    const event = await h.compact('ses_big');

    expect(event.result?.metadata?.keepID).toBe(big);
    // The Observer read the unit during the catch-up; the checkpoint shows its output cut at
    // 1,250 characters.
    expect(h.calls.some((call) => call.prompt.includes('Reading the schema.'))).toBe(true);
    expect(recentOf(h, 'ses_big')).not.toContain('SCHEMAEND');
    const stored = (await h.units('ses_big')).find((unit) => unit.id === big)!;
    expect(h.runtime.engine('ses_big').getUnobservedMessages([stored], (await h.record('ses_big'))!)).toEqual([]);
    const next = await h.context('ses_big');
    expect(count(sentText(next), 'Read the generated schema.')).toBe(1);
    expect(h.violations).toEqual([]);
  });

  it('cuts a large request it carries to the kept budget', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_req');
    h.user('ses_req', `Apply this spec: ${filler('SPEC', 9_000)} SPECEND`);
    await h.context('ses_req');
    await toolLoop(h, 'ses_req', 'REQ', 4);

    const event = await h.compact('ses_req');

    const request = (event.result?.metadata?.['mastra-om'] as { request: string }).request;
    expect(request.endsWith(REQUEST_CUT)).toBe(true);
    expect(request).not.toContain('SPECEND');
    expect(counter.countString(request)).toBeLessThanOrEqual(KEEP_TOKENS + 20);
    expect(event.result?.summary).toContain(request);
    await h.context('ses_req');
    expect(h.violations).toEqual([]);
  });

  it('works after OpenCode applied its own precomputed summary', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_own');
    h.user('ses_own', 'Rename the date module.');
    await h.context('ses_own');
    await toolLoop(h, 'ses_own', 'OWN', 4);
    const anchor = h.reply('ses_own', 'Renamed the first file.');
    expect((await h.compact('ses_own', { cut: anchor, store: false })).result).toBeUndefined();
    // OpenCode swaps in the summary it prepared in the background; the plugin did no work for it.
    h.opencodeCompaction('ses_own', 'OPENCODE-PRECOMPUTED: renaming the date module.');
    await h.context('ses_own');
    await toolLoop(h, 'ses_own', 'LATER', 4);

    const event = await h.compact('ses_own');

    expect(event.result).toBeDefined();
    await h.context('ses_own');
    h.user('ses_own', 'Next task.');
    await h.context('ses_own');
    expect(h.violations).toEqual([]);
  });
});

describe('keptRange', () => {
  /** A stored copy of a unit with `text`, for the token count. */
  const copy = (id: string, text: string): MastraDBMessage => ({
    id,
    role: 'user',
    createdAt: new Date(),
    threadId: 'ses_k',
    content: { format: 2, parts: [{ type: 'text', text }] },
  });
  const engine = { getTokenCounter: () => counter };
  /** A unit draft with only what the range reads. */
  const draft = (hostId: string): UnitDraft => ({ hostId, role: 'user', parts: [], hookIndexes: [], origin: 'user' });

  it('keeps a unit with no stored copy, such as an image-only message, inside the range', () => {
    // Persistence drops a message whose parts all filter out, so it has no stored copy; nothing
    // would hold it if it fell before the kept range.
    const units = [draft('msg_old'), draft('msg_image'), draft('msg_ask'), draft('msg_fix')];
    const stored = new Map([
      ['msg_old', copy('msg_old', filler('OLD', 6_000))],
      ['msg_ask', copy('msg_ask', 'What is wrong with the button?')],
      ['msg_fix', copy('msg_fix', 'Fix it.')],
    ]);
    const unobserved = new Set(['msg_old', 'msg_ask', 'msg_fix']);

    expect(keptRange(engine, units, stored, unobserved)).toEqual({ start: 1, observe: false });
  });
});

describe('compactionResult', () => {
  /** A unit draft with only what the result reads. */
  const unit = (hostId: string, origin: UnitDraft['origin'], extra: Partial<UnitDraft> = {}): UnitDraft => ({
    hostId,
    role: origin === 'assistant' ? 'assistant' : 'user',
    parts: [],
    hookIndexes: [],
    origin,
    ...extra,
  });

  it('carries the request from the previous checkpoint when no user message is in view', () => {
    const checkpoint = unit('msg_cp', 'checkpoint', {
      metadata: { 'mastra-om': { cursor: 1, request: 'Rename the helper.' }, recent: '[User]: Old request' },
    });
    const result = compactionResult([checkpoint, unit('msg_a', 'assistant')], 1, 5);

    expect(result.summary).toBe(`${SUMMARY_KEPT}\n\n${REQUEST_LINE}\nRename the helper.`);
    expect(result.metadata).toEqual({ 'mastra-om': { cursor: 5, request: 'Rename the helper.' }, keepID: 'msg_a' });
  });

  it('ends the sentence after the system prompt when nothing is kept', () => {
    const result = compactionResult([unit('msg_cp', 'checkpoint')], 1, 5);
    expect(result).toEqual({ summary: SUMMARY_ALONE, metadata: { 'mastra-om': { cursor: 5 } } });
  });

  it('leaves the request out of the summary when it is in the kept range', () => {
    const request = unit('msg_u', 'user', { parts: [{ type: 'text', text: 'Fix it.' }] });
    const result = compactionResult([unit('msg_old', 'user'), request, unit('msg_a', 'assistant')], 1, 5);
    expect(result.summary).toBe(SUMMARY_KEPT);
    expect(result.metadata).toEqual({ 'mastra-om': { cursor: 5, request: 'Fix it.' }, keepID: 'msg_u' });
  });
});
