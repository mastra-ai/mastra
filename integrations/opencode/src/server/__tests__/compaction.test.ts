import { afterEach, describe, expect, it } from 'vitest';
import { startHost } from '../../__tests__/test-utils/history.js';
import type { Host, HostOptions } from '../../__tests__/test-utils/history.js';
import { filler, textOf } from '../../__tests__/test-utils/turn.js';
import { REQUEST_LINE } from '../compaction.js';
import { HostModelError } from '../model.js';
import { existingMemo } from '../turn-state.js';

// The compaction hook on the real runtime and engine, with a fake OpenCode (test-utils/history.ts).

let host: Host | undefined;

afterEach(async () => {
  await host?.close();
  host = undefined;
});

async function start(options: HostOptions = {}): Promise<Host> {
  host = await startHost(options);
  return host;
}

function sentText(event: { messages: Parameters<typeof textOf>[0][] }): string {
  return event.messages.map(message => textOf(message)).join('\n');
}

function count(text: string, needle: string): number {
  return text.split(needle).length - 1;
}

function recentOf(h: Host, sessionID: string): string {
  const checkpoint = h.history(sessionID)[0];
  return checkpoint?.type === 'compaction' && typeof checkpoint.metadata?.recent === 'string'
    ? checkpoint.metadata.recent
    : '';
}

// Three finished exchanges, then a request the model has not answered, as on an overflow.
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

async function toolLoop(h: Host, sessionID: string, label: string, steps: number, tokens = 1_500) {
  for (let step = 0; step < steps; step++) {
    h.reply(sessionID, `${label} step ${step}.`, [{ name: 'read', output: filler(`${label}${step}OUT`, tokens) }]);
    await h.context(sessionID);
  }
  await h.runtime.engine(sessionID).settled({ threadId: sessionID });
}

describe('compaction of a managed session', () => {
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

    const event = await h.compact('ses_pre', { cut: reply });

    expect(event.result).toBeUndefined();
    expect(h.calls.length).toBe(calls);
    const stored = new Set((await h.units('ses_pre')).map(unit => unit.id));
    expect(
      h
        .rows('ses_pre')
        .filter(row => row.id !== reply)
        .every(row => stored.has(row.id)),
    ).toBe(true);
  });

  it('leaves the result unset and pauses memory when the Observer fails', async () => {
    const h = await start({ observer: () => new HostModelError('observer', 'Invalid API key', { status: 401 }) });
    await sessionWithRequest(h, 'ses_f');
    const before = h.calls.length;

    const event = await h.compact('ses_f');

    expect(event.result).toBeUndefined();
    expect(h.calls.length).toBeGreaterThan(before);
    expect(h.runtime.status.get('ses_f').lastError?.message).toContain('Memory is paused until');
    const failures = h.runtime.status.recent('ses_f').filter(entry => entry.kind === 'failure');
    expect(failures.length).toBeGreaterThan(0);
    expect(failures.every(entry => entry.role === 'observer')).toBe(true);
    expect(existingMemo(h.runtime, 'ses_f')?.pausedUntil).toBeGreaterThan(Date.now());

    const during = h.calls.length;
    const entries = h.runtime.status.recent('ses_f').length;
    const again = await h.compact('ses_f');
    expect(again.result).toBeUndefined();
    expect(h.calls.length).toBe(during);
    expect(h.runtime.status.recent('ses_f')).toHaveLength(entries);
  });

  it('observes an oversized newest unit and still keeps it visible', async () => {
    const h = await start({ messageTokens: 40_000 });
    h.session('ses_big');
    h.user('ses_big', 'Read the generated schema.');
    await h.context('ses_big');
    await toolLoop(h, 'ses_big', 'SMALL', 2, 500);
    const big = h.reply('ses_big', 'Reading the schema.', [
      { name: 'read', output: `${filler('SCHEMA', 6_000)} SCHEMAEND` },
    ]);
    await h.context('ses_big');

    const event = await h.compact('ses_big');

    expect(event.result?.metadata?.keepID).toBe(big);
    expect(h.calls.some(call => call.prompt.includes('Reading the schema.'))).toBe(true);
    expect(recentOf(h, 'ses_big')).not.toContain('SCHEMAEND');
    const stored = (await h.units('ses_big')).find(unit => unit.id === big)!;
    expect(h.runtime.engine('ses_big').getUnobservedMessages([stored], (await h.record('ses_big'))!)).toEqual([]);
    const next = await h.context('ses_big');
    expect(count(sentText(next), 'Read the generated schema.')).toBe(1);
    expect(h.violations).toEqual([]);
  });
});
