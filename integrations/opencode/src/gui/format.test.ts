import { describe, expect, it } from 'vitest';
import { MAX_TOKENS, MIN_MESSAGE_TOKENS, MIN_OBSERVATION_TOKENS } from '../rpc.js';
import type { RpcStatus } from '../rpc.js';
import {
  activityKey,
  activityText,
  activityToast,
  parseThreshold,
  pillLine,
  pillText,
  recentKeys,
  recordLine,
  statusSummary,
} from './format.js';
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

  it('says memory is off, and what to do, for an unmanaged session', () => {
    const off = (reason: RpcStatus['reason']) => pillText(pillLine(ready(status({ managed: false, reason }))));
    expect(off('child')).toBe('memory: off (subagent)');
    expect(off('backlog')).toBe('memory: off (attach from the menu)');
    expect(off('disabled')).toBe('memory: off (disabled)');
    expect(off('invalid-options')).toBe('memory: off (fix plugin options)');
    expect(off('error')).toBe('memory: off (error, see the menu)');
  });

  it('shows no pill on a server without the server part, as the TUI shows no footer', () => {
    const view: SessionView = { sessionID: 'ses_1', availability: 'unavailable', activity: [] };
    expect(pillLine(view)).toEqual({ kind: 'hidden' });
    expect(statusSummary(view)).toBe('Memory is not on this server.');
  });

  it('shows nothing before the first answer, so the pill never flashes a guess', () => {
    expect(pillLine({ sessionID: 'ses_1', availability: 'loading', activity: [] })).toEqual({ kind: 'hidden' });
    expect(pillLine({ sessionID: 'ses_1', availability: 'failed', activity: [] })).toEqual({ kind: 'hidden' });
  });
});

describe('menu text', () => {
  it('summarises a buffering session with its waiting observations', () => {
    const view = ready(status({ phase: 'buffering', pendingTokens: 30_000, bufferedChunks: 3 }));
    expect(statusSummary(view)).toBe('Memory is on: 30/100k 30%, buffering, 3 observations waiting');
    expect(statusSummary({ sessionID: 'ses_1', availability: 'loading', activity: [] })).toBe('Loading...');
    expect(statusSummary({ sessionID: 'ses_1', availability: 'failed', activity: [] })).toBe(
      'Could not load the memory status.',
    );
  });

  it('names the agent whose model to change after a failure', () => {
    const failure = (role?: 'observer' | 'reflector') =>
      activityToast({ at: 0, kind: 'failure', text: 'Reflector timed out', ...(role ? { role } : {}) })?.description;
    expect(failure('reflector')).toBe(
      'Reflector timed out. To use another model, set agents.reflector.model in opencode.json.',
    );
    expect(failure('observer')).toContain('set agents.observer.model in');
    expect(failure()).toContain('set agents.observer.model or agents.reflector.model in');
  });

  it('toasts activations and failures only', () => {
    expect(activityToast({ at: 0, kind: 'activation', text: 'Activated 2 chunks' })).toEqual({
      title: 'Memory',
      description: 'Activated 2 chunks',
      variant: 'default',
    });
    expect(activityToast({ at: 0, kind: 'reflection', text: 'Reflected' })).toBeUndefined();
    expect(activityToast({ at: 0, kind: 'observation', text: 'Observed' })).toBeUndefined();
  });

  it('lets the same forwarded event through once', () => {
    const seen = recentKeys(2);
    const entry = { sessionID: 'ses_1', at: 5, kind: 'activation' as const, text: 'Activated' };
    expect(seen.add(activityKey(entry))).toBe(true);
    expect(seen.add(activityKey({ ...entry }))).toBe(false);
    expect(seen.add(activityKey({ ...entry, sessionID: 'ses_2' }))).toBe(true);
    expect(seen.add(activityKey({ ...entry, at: 6 }))).toBe(true);
    // The oldest key fell out once the filter held more than two.
    expect(seen.add(activityKey(entry))).toBe(true);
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
