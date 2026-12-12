import { describe, expect, it } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import type { RpcStatus } from '../../rpc.js';
import {
  activityText,
  DESKTOP_HINTS,
  formatTokens,
  modelText,
  observationLines,
  parseThreshold,
  phaseExplanation,
  pillText,
  recordLine,
  relativeTime,
  statusLine,
  statusSummary,
  TUI_HINTS,
} from '../format.js';
import type { SessionView } from '../status-source.js';

const ready = (patch: Partial<RpcStatus> = {}): SessionView => ({
  sessionID: 'ses_a',
  availability: 'ready',
  status: status(patch),
  activity: [],
});

describe('counter and status text', () => {
  it.each([
    // Messages against the effective observation threshold; observations stay out of the counter.
    [
      { phase: 'observing', pendingTokens: 2_600, messageThreshold: 8_000, observationTokens: 8_000 },
      '2.6k/8k observing',
    ],
    [{ pendingTokens: 40 }, '<0.1k/60k'],
    [{ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } }, '0/60k attaching 2/5'],
    [{ managed: false, reason: 'child' }, 'memory: off (subagent)'],
    [{ managed: false, reason: 'backlog' }, 'memory: off (attach from the menu)'],
    [{ managed: false, reason: 'invalid-options' }, 'memory: off (fix plugin options)'],
    [{ managed: false, reason: 'error' }, 'memory: off (error, see the menu)'],
  ] as const)('shows %o as %s on the desktop pill', (patch, text) => {
    expect(pillText(statusLine(ready(patch), DESKTOP_HINTS))).toBe(text);
  });

  it('points at /memory in the TUI where the desktop points at its menu', () => {
    expect(statusLine(ready({ managed: false, reason: 'backlog' }), TUI_HINTS)).toEqual({
      kind: 'off',
      reason: 'run /memory attach',
    });
    expect(statusLine(ready({ managed: false, reason: 'error' }), TUI_HINTS)).toEqual({
      kind: 'off',
      reason: 'error, see /memory',
    });
    expect(statusSummary(ready({ managed: false, reason: 'backlog' }), TUI_HINTS)).toContain('Run /memory attach');
  });

  it('hides the line while loading or without a server part, and says why in the summary', () => {
    for (const availability of ['loading', 'unavailable', 'failed'] as const) {
      expect(statusLine({ sessionID: 'ses_a', availability, activity: [] }, DESKTOP_HINTS)).toEqual({
        kind: 'hidden',
      });
    }
    expect(statusSummary({ sessionID: 'ses_a', availability: 'failed', activity: [] }, DESKTOP_HINTS)).toBe(
      'Could not load the memory status.',
    );
    expect(
      statusSummary(ready({ phase: 'buffering', pendingTokens: 2_600, messageThreshold: 8_000 }), DESKTOP_HINTS),
    ).toBe('Memory is on. Messages 2.6k of 8k, observations 0 of 40k.');
    expect(
      statusSummary(ready({ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } }), DESKTOP_HINTS),
    ).toBe("Memory is reading this session's history in batches: 2 of 5 done.");
    expect(phaseExplanation(ready({ phase: 'buffering' }))).toContain('Requests do not wait');
    expect(phaseExplanation(ready({ phase: 'observing' }))).toContain('Requests wait until it finishes');
    expect(phaseExplanation(ready({ bufferedChunks: 2 }))).toContain('reach the threshold');
    expect(phaseExplanation(ready())).toBeUndefined();
  });

  it('counts tokens and ages as Mastra Code does', () => {
    expect([0, 450, 12_345, 40_000, -5].map(formatTokens)).toEqual(['0', '0.5', '12.3', '40', '0']);
    const now = 10 * 24 * 3_600_000;
    expect([59_000, 60_000, 3 * 3_600_000, 2 * 24 * 3_600_000].map(ago => relativeTime(now - ago, now))).toEqual([
      'now',
      '1m',
      '3h',
      '2d',
    ]);
    const record = { sessionID: 'ses_a', observationTokens: 4_200, generation: 2, updatedAt: 0 };
    expect(recordLine(record, 5 * 60_000)).toBe('4.2k tokens, reflected 2x, updated 5m ago');
    expect(activityText({ at: 1, kind: 'observation', text: 'Observed\n 12 messages ' })).toBe('Observed 12 messages');
    expect(activityText({ at: 1, kind: 'fork', text: '' })).toBe('Session forked');
    expect(['', 'a/m#none', 'a/m#low'].map(modelText)).toEqual(['not used yet', 'a/m', 'a/m (reasoning: low)']);
  });

  it('splits observations into dates, observations and their indented steps, each date once', () => {
    const text =
      'Date: Dec 11, 2026\n* 🔴 (14:33) Agent debugging auth\n  * -> ran git status\n    * ✅ Tests pass\n\n' +
      'Date: Dec 11, 2026\n* 🟡 (14:40) Build fixed\nDate: Dec 12, 2026';
    expect(observationLines(text)).toEqual([
      { kind: 'date', depth: 0, lead: '', text: 'Date: Dec 11, 2026' },
      { kind: 'item', depth: 0, lead: '🔴 (14:33)', text: 'Agent debugging auth' },
      { kind: 'item', depth: 1, lead: '->', text: 'ran git status' },
      { kind: 'item', depth: 2, lead: '', text: '✅ Tests pass' },
      { kind: 'item', depth: 0, lead: '🟡 (14:40)', text: 'Build fixed' },
      { kind: 'date', depth: 0, lead: '', text: 'Date: Dec 12, 2026' },
    ]);
  });
});

describe('threshold input', () => {
  const hint = 'Enter a whole number of tokens from 5000 to 1000000.';
  it.each([
    ['60000', { value: 60_000 }],
    [' 5000 ', { value: 5_000 }],
    ['60', { error: hint }],
    ['60k', { error: hint }],
    ['60,000', { error: hint }],
    ['1000001', { error: hint }],
  ])('reads %s as %o, a plain whole number of tokens only', (input, result) => {
    expect(parseThreshold('messageTokens', input)).toEqual(result);
  });
});
