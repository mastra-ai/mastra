import { describe, expect, it } from 'vitest';
import { MAX_TOKENS, MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type { RpcStatus } from '../rpc.js';
import { activityText, parseThreshold, pillLine, pillText, recordLine, statusSummary } from './format.js';
import type { SessionView } from './view-state.js';

/** A managed session with the preset thresholds, idle and empty. */
function status(patch: Partial<RpcStatus> = {}): RpcStatus {
  return {
    sessionID: 'ses_1',
    managed: true,
    phase: 'idle',
    pendingTokens: 0,
    messageThreshold: 60_000,
    observationTokens: 0,
    observationThreshold: 40_000,
    bufferedChunks: 0,
    models: { observer: 'anthropic/claude-haiku-5-5', reflector: 'anthropic/claude-haiku-5-5' },
    ...patch,
  };
}

/** A view whose fetch answered with `status`. */
function ready(value: RpcStatus): SessionView {
  return { sessionID: value.sessionID, availability: 'ready', status: value, activity: [] };
}

describe('pill text', () => {
  it('shows the TUI footer counter while memory observes', () => {
    const line = pillLine(ready(status({ phase: 'observing', pendingTokens: 12_345, observationTokens: 8_000 })));
    // 20,345 of 100,000 tokens.
    expect(pillText(line)).toBe('20.3/100k 20% observing');
  });

  it('leaves the phase out while idle', () => {
    expect(pillText(pillLine(ready(status({ pendingTokens: 60_000 }))))).toBe('60/100k 60%');
  });

  it('shows attach progress for a backlog session being attached', () => {
    const line = pillLine(ready(status({ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } })));
    expect(pillText(line)).toBe('0/100k 0% attaching 2/5');
  });

  it('says memory is off, and why, for an unmanaged session', () => {
    expect(pillText(pillLine(ready(status({ managed: false, reason: 'backlog' }))))).toBe('memory: off (not attached)');
    expect(pillText(pillLine(ready(status({ managed: false, reason: 'invalid-options' }))))).toBe(
      'memory: off (invalid options)',
    );
  });

  it('shows the unmanaged state on a server without the server part', () => {
    const view: SessionView = { sessionID: 'ses_1', availability: 'unavailable', activity: [] };
    expect(pillText(pillLine(view))).toBe('memory: off (unavailable)');
    expect(statusSummary(view)).toBe('Memory is not available on this server.');
  });

  it('shows nothing before the first answer, so the pill never flashes a guess', () => {
    expect(pillLine({ sessionID: 'ses_1', availability: 'loading', activity: [] })).toEqual({ kind: 'hidden' });
    expect(pillLine({ sessionID: 'ses_1', availability: 'failed', activity: [] })).toEqual({ kind: 'hidden' });
  });
});

describe('menu text', () => {
  it('summarises a buffering session with its buffered chunks', () => {
    const view = ready(status({ phase: 'buffering', pendingTokens: 30_000, bufferedChunks: 2 }));
    expect(statusSummary(view)).toBe('On: 30/100k 30%, buffering, 2 buffered');
  });

  it('falls back to a default text for an activity entry without one', () => {
    expect(activityText({ at: 0, kind: 'reflection', text: '  ' })).toBe('Observations reflected');
    expect(activityText({ at: 0, kind: 'failure', text: 'Observer\n  timed out' })).toBe('Observer timed out');
  });

  it('describes the observation record under the dialog title', () => {
    const now = 10 * 60_000;
    const record = { sessionID: 'ses_1', observationTokens: 4_200, generation: 2, updatedAt: now - 5 * 60_000 };
    expect(recordLine(record, now)).toBe('4.2k tokens, reflected 2x, updated 5m ago');
  });
});

describe('threshold input', () => {
  it('reads the forms a user types', () => {
    expect(parseThreshold('messageTokens', '60k')).toEqual({ value: 60_000 });
    expect(parseThreshold('messageTokens', '60')).toEqual({ value: 60_000 });
    expect(parseThreshold('messageTokens', '60,000')).toEqual({ value: 60_000 });
    expect(parseThreshold('observationTokens', '1.5k')).toEqual({ value: 1_500 });
  });

  it('refuses values the server would reject, at the bounds from the RPC contract', () => {
    expect(parseThreshold('messageTokens', String(MIN_MESSAGE_TOKENS))).toEqual({ value: MIN_MESSAGE_TOKENS });
    expect(parseThreshold('messageTokens', String(MIN_MESSAGE_TOKENS - 1))).toHaveProperty('error');
    expect(parseThreshold('observationTokens', String(MIN_OBSERVATION_TOKENS))).toEqual({
      value: MIN_OBSERVATION_TOKENS,
    });
    expect(parseThreshold('observationTokens', String(MAX_TOKENS + 1))).toHaveProperty('error');
    expect(parseThreshold('messageTokens', 'lots')).toEqual({
      error: 'Enter a value from 5k to 1000k, such as 60k.',
    });
  });
});
