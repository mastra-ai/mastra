import { describe, expect, it } from 'vitest';
import type { RpcStatus } from '../rpc.js';
import type { SessionView } from '../ui/view-state.js';
import { activityToast, pillLine, pillText, statusSummary } from './format.js';

// The desktop's own wording. The formatters it shares with the TUI are tested in
// src/ui/format.test.ts.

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

  it('says memory is off, and points at the menu where the TUI names /memory', () => {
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
    expect(statusSummary(view)).toBe('Memory is not installed for this project. Add @mastra/opencode to its plugins.');
  });

  it('shows nothing before the first answer, so the pill never flashes a guess', () => {
    expect(pillLine({ sessionID: 'ses_1', availability: 'loading', activity: [] })).toEqual({ kind: 'hidden' });
    expect(pillLine({ sessionID: 'ses_1', availability: 'failed', activity: [] })).toEqual({ kind: 'hidden' });
  });
});

describe('menu text', () => {
  it('tells a backlog session to attach from the menu', () => {
    expect(statusSummary(ready(status({ managed: false, reason: 'backlog' })))).toBe(
      'This session had too much history when memory first saw it. Attach it from the menu to observe it in batches.',
    );
  });

  it('names the agent whose model to change after a failure', () => {
    const failure = (role?: 'observer' | 'reflector') =>
      activityToast({ at: 0, kind: 'failure', text: 'Reflector timed out', ...(role ? { role } : {}) })?.description;
    expect(failure('reflector')).toBe(
      'Reflector timed out. To use another model, set agents.reflector.model in opencode.json.',
    );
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
    expect(activityToast({ at: 0, kind: 'fork', text: 'Forked; memory copied from the parent' })).toBeUndefined();
  });
});
