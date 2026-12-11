import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import type { RpcStatus } from '../rpc.js';
import { NOT_INSTALLED } from '../ui/format.js';
import type { SessionView } from '../ui/view-state.js';
import { footerLine, statusSummary } from './format.js';

/** A loaded view of a session with the given status. */
function ready(patch: Partial<RpcStatus> = {}): SessionView {
  return { sessionID: 'ses_a', availability: 'ready', status: status(patch), activity: [] };
}

describe('footer line', () => {
  it('counts pending and observation tokens against both thresholds', () => {
    expect(footerLine(ready({ pendingTokens: 9_345, observationTokens: 3_000 }))).toEqual({
      kind: 'on',
      counter: '12.3/100k',
      percent: 12,
      buffered: false,
    });
  });

  it('uses the effective thresholds the server reports after the context-window guard', () => {
    const line = footerLine(ready({ pendingTokens: 20_000, messageThreshold: 30_000, observationThreshold: 10_000 }));
    expect(line).toMatchObject({ counter: '20/40k', percent: 50 });
  });

  it('names the phase while memory works and marks buffered observations', () => {
    expect(footerLine(ready({ phase: 'observing' }))).toMatchObject({ label: 'observing' });
    expect(footerLine(ready({ phase: 'reflecting' }))).toMatchObject({ label: 'reflecting' });
    expect(footerLine(ready({ phase: 'buffering', bufferedChunks: 2 }))).toMatchObject({
      label: 'buffering',
      buffered: true,
    });
    expect(footerLine(ready({ phase: 'idle' }))).not.toHaveProperty('label');
  });

  it('shows attach progress on a backlog session instead of memory: off', () => {
    const line = footerLine(ready({ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } }));
    expect(line).toMatchObject({ kind: 'on', label: 'attaching 2/5' });
  });

  it('says why memory is off for each unmanaged reason', () => {
    expect(footerLine(ready({ managed: false, reason: 'child' }))).toEqual({ kind: 'off', reason: 'subagent' });
    expect(footerLine(ready({ managed: false, reason: 'backlog' }))).toEqual({
      kind: 'off',
      reason: 'run /memory attach',
    });
    expect(footerLine(ready({ managed: false, reason: 'disabled' }))).toEqual({ kind: 'off', reason: 'disabled' });
    expect(footerLine(ready({ managed: false, reason: 'invalid-options' }))).toEqual({
      kind: 'off',
      reason: 'fix plugin options',
    });
    expect(footerLine(ready({ managed: false, reason: 'error' }))).toEqual({ kind: 'off', reason: 'error, see /memory' });
    expect(footerLine(ready({ managed: false }))).toEqual({ kind: 'off' });
  });

  it('shows nothing in a project whose server has no memory plugin, and nothing while loading', () => {
    expect(footerLine({ sessionID: 'ses_a', availability: 'unavailable', activity: [] })).toEqual({ kind: 'hidden' });
    expect(footerLine({ sessionID: 'ses_a', availability: 'loading', activity: [] })).toEqual({ kind: 'hidden' });
    expect(footerLine({ sessionID: 'ses_a', availability: 'failed', activity: [] })).toEqual({ kind: 'hidden' });
    expect(footerLine(undefined)).toEqual({ kind: 'hidden' });
  });

  it('leaves the percentage out when the server reports no capacity', () => {
    const line = footerLine(ready({ messageThreshold: 0, observationThreshold: 0 }));
    expect(line).toEqual({ kind: 'on', counter: '0/0k', buffered: false });
  });
});

describe('dialog status summary', () => {
  it('reads as one line with the counter, phase and buffered count', () => {
    expect(statusSummary(ready({ pendingTokens: 30_000, phase: 'buffering', bufferedChunks: 3 }))).toBe(
      'Memory is on: 30/100k 30%, buffering, 3 observations waiting',
    );
    expect(statusSummary(ready({ bufferedChunks: 1 }))).toBe('Memory is on: 0/100k 0%, idle, 1 observation waiting');
    expect(statusSummary(ready())).toBe('Memory is on: 0/100k 0%, idle');
  });

  it('explains an unmanaged session in a sentence', () => {
    expect(statusSummary(ready({ managed: false, reason: 'backlog' }))).toContain('/memory attach');
    expect(statusSummary(ready({ managed: false, reason: 'invalid-options' }))).toBe(
      'Memory is off: the plugin options in opencode.json are invalid. Fix them and save.',
    );
  });

  it('explains a missing server part and a failed load', () => {
    expect(statusSummary({ sessionID: 'ses_a', availability: 'unavailable', activity: [] })).toBe(NOT_INSTALLED);
    expect(statusSummary({ sessionID: 'ses_a', availability: 'failed', activity: [] })).toBe(
      'Could not load the memory status.',
    );
    expect(statusSummary(undefined)).toBe('Loading...');
  });
});
