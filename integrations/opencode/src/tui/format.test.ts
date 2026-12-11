import { describe, expect, it } from 'vitest';
import { status } from '../../test/tui/fixtures/status.js';
import type { RpcStatus } from '../rpc.js';
import {
  activityText,
  footerLine,
  formatThreshold,
  formatTokens,
  modelText,
  NOT_INSTALLED,
  recentActivity,
  recordLine,
  relativeTime,
  statusSummary,
} from './format.js';
import type { SessionView } from './view-state.js';

/** A loaded view of a session with the given status. */
function ready(patch: Partial<RpcStatus> = {}): SessionView {
  return { sessionID: 'ses_a', availability: 'ready', status: status(patch), activity: [] };
}

describe('token formatting', () => {
  it('matches Mastra Code: one decimal for used tokens, whole thousands for capacity', () => {
    expect(formatTokens(0)).toBe('0');
    expect(formatTokens(12_345)).toBe('12.3');
    expect(formatTokens(40_000)).toBe('40');
    expect(formatTokens(450)).toBe('0.5');
    expect(formatTokens(-5)).toBe('0');
    expect(formatThreshold(100_000)).toBe('100k');
    expect(formatThreshold(2_500)).toBe('2.5k');
  });
});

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

  it('says when a model is not resolved yet', () => {
    expect(modelText('')).toBe('set on first use');
    expect(modelText('openai/gpt-luna')).toBe('openai/gpt-luna');
  });
});

describe('observations record line', () => {
  it('gives size, reflections and age, leaving out what the record lacks', () => {
    const base = { sessionID: 'ses_a', observationTokens: 4_200, generation: 0 };
    expect(recordLine(base, 0)).toBe('4.2k tokens');
    expect(recordLine({ ...base, generation: 2, updatedAt: 0 }, 5 * 60_000)).toBe(
      '4.2k tokens, reflected 2x, updated 5m ago',
    );
    expect(recordLine({ ...base, updatedAt: 0 }, 1_000)).toBe('4.2k tokens, updated just now');
  });
});

describe('sidebar activity', () => {
  it('shows relative times in the largest whole unit', () => {
    const now = 10 * 24 * 3_600_000;
    expect(relativeTime(now - 59_000, now)).toBe('now');
    expect(relativeTime(now + 5_000, now)).toBe('now');
    expect(relativeTime(now - 60_000, now)).toBe('1m');
    expect(relativeTime(now - 59 * 60_000, now)).toBe('59m');
    expect(relativeTime(now - 3 * 3_600_000, now)).toBe('3h');
    expect(relativeTime(now - 2 * 24 * 3_600_000, now)).toBe('2d');
  });

  it('keeps entries on one line and fills in empty text', () => {
    expect(activityText({ at: 1, kind: 'observation', text: 'Observed\n 12 messages ' })).toBe('Observed 12 messages');
    expect(activityText({ at: 1, kind: 'activation', text: '  ' })).toBe('Observations activated');
  });

  it('lists the newest entries first', () => {
    const entries = [1, 2, 3, 4].map(at => ({ at, kind: 'observation' as const, text: `#${at}` }));
    expect(recentActivity(entries, 2).map(entry => entry.text)).toEqual(['#4', '#3']);
  });
});
