import { describe, expect, it } from 'vitest';
import { status } from '../../__tests__/__fixtures__/status.js';
import type { RpcStatus } from '../../rpc.js';
import * as texts from '../../texts.js';
import {
  activityText,
  formatTokens,
  modelText,
  observationLines,
  parseThreshold,
  phaseExplanation,
  pillText,
  plainMarkdown,
  recordLine,
  relativeTime,
  statusLine,
  statusSummary,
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
    // Before the first decision: no reason and no recorded thresholds, so no counter.
    [{ managed: false, messageThreshold: undefined, observationThreshold: undefined }, 'memory'],
    [{ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } }, 'attaching 2/5'],
    [{ managed: false, reason: 'child' }, 'memory: off (subagent)'],
    [{ managed: false, reason: 'backlog' }, 'memory: off (attach from the menu)'],
    [{ managed: false, reason: 'invalid-options' }, 'memory: off (fix plugin options)'],
    [{ managed: false, reason: 'error' }, 'memory: off (error, see the menu)'],
  ] as const)('shows %o as %s on the desktop pill', (patch, text) => {
    expect(pillText(statusLine(ready(patch), texts.DESKTOP_HINTS))).toBe(text);
  });

  it('points at /memory in the TUI where the desktop points at its menu', () => {
    expect(statusLine(ready({ managed: false, reason: 'backlog' }), texts.TUI_HINTS)).toEqual({
      kind: 'off',
      reason: 'run /memory attach',
    });
    expect(statusLine(ready({ managed: false, reason: 'error' }), texts.TUI_HINTS)).toEqual({
      kind: 'off',
      reason: 'error, see /memory',
    });
    expect(statusSummary(ready({ managed: false, reason: 'backlog' }), texts.TUI_HINTS)).toContain(
      'Run /memory attach',
    );
  });

  it('hides the line while loading or without a server part, and says why in the summary', () => {
    for (const availability of ['loading', 'unavailable', 'failed'] as const) {
      expect(statusLine({ sessionID: 'ses_a', availability, activity: [] }, texts.DESKTOP_HINTS)).toEqual({
        kind: 'hidden',
      });
    }
    expect(statusSummary({ sessionID: 'ses_a', availability: 'failed', activity: [] }, texts.DESKTOP_HINTS)).toBe(
      'Could not load the memory status.',
    );
    expect(
      statusSummary(ready({ phase: 'buffering', pendingTokens: 2_600, messageThreshold: 8_000 }), texts.DESKTOP_HINTS),
    ).toBe('Memory is on. Messages 2.6k of 8k, observations 0 of 40k.');
    expect(
      statusSummary(ready({ managed: false, reason: 'backlog', attach: { done: 2, total: 5 } }), texts.DESKTOP_HINTS),
    ).toBe("Memory is reading this session's history in batches: 2 of 5 done.");
    expect(statusSummary(ready({ managed: false }), texts.DESKTOP_HINTS)).toBe(texts.UNDECIDED);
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
      'Date: Dec 11, 2026\n* 🟡 (14:40) Build fixed\n  ✅ (14:40) Build green\n* 🟢 (14:41) Lint clean\n' +
      '* ⭐ (14:42) Odd marker\n* Plain bullet\nThread: other\n\n--- message boundary (2026-12-12T16:34:47.953Z) ---\n\n' +
      'Date: Dec 12, 2026';
    expect(observationLines(text)).toEqual([
      { kind: 'date', depth: 0, text: 'Dec 11, 2026' },
      { kind: 'item', depth: 0, priority: 'high', time: '14:33', text: 'Agent debugging auth' },
      { kind: 'step', depth: 1, text: 'ran git status' },
      { kind: 'step', depth: 2, priority: 'done', text: 'Tests pass' },
      { kind: 'item', depth: 0, priority: 'medium', time: '14:40', text: 'Build fixed' },
      { kind: 'item', depth: 1, priority: 'done', time: '14:40', text: 'Build green' },
      { kind: 'item', depth: 0, priority: 'low', time: '14:41', text: 'Lint clean' },
      // What does not match the shape prints as it is.
      { kind: 'item', depth: 0, text: '⭐ (14:42) Odd marker' },
      { kind: 'item', depth: 0, text: 'Plain bullet' },
      { kind: 'text', depth: 0, text: 'Thread: other' },
      { kind: 'date', depth: 0, text: 'Dec 12, 2026' },
    ]);
  });

  // Only the formatter's own markers count; object keys such as `constructor` once did.
  it.each(['constructor ran twice', '__proto__ is set', '✓ done already'])('keeps a bullet starting %s whole', text => {
    expect(observationLines(`* ${text}`)).toEqual([{ kind: 'item', depth: 0, text }]);
  });
});

it.each([
  '# Title',
  '- item\n1. first\n2) second\n+ [x] done',
  '> quote',
  'Title\n=====\n\n---',
  '    four spaces first, two last  ',
  '\ttab first\r\n\r\nafter a blank line',
  '| a | b |\n|---|---|\n| 1 | 2 |',
  '```js\ncode\n```\n~~~',
  '<br><b>bold</b><!-- gone --><details>',
  '$x^2$ $$y$$ \\(z\\) \\[w\\]',
  '~~old~~ **bold** _it_ `code` a\\*b',
  '&amp; &#35; &copy;',
  '[text](https://example.com) ![image][ref] [^1]\n[ref]: /url',
  '<https://example.com> <me@example.com> https://example.com/a_b_c?d=*e*',
  ':smile: été 你好 🔴',
])('escapes markdown so that %j draws as it is', text => {
  const source = plainMarkdown(text);
  // Nothing but letters, digits, inner spaces and entities is left for a parser to act on.
  expect(source).toMatch(/^(?! )(?:[a-z0-9 ]|[^\0-\x7f]|&#\d+;)*(?<! )$/i);
  expect(source.replace(/&#(\d+);/g, (_, code) => String.fromCharCode(Number(code)))).toBe(text);
});

describe('threshold input', () => {
  const hint = 'Enter a whole number of tokens from 5000 to 1000000, or leave it empty for the default.';
  it.each([
    ['60000', { value: 60_000 }],
    [' 5000 ', { value: 5_000 }],
    [' ', { value: null }],
    ['0.15', { error: hint }],
    ['60', { error: hint }],
    ['60k', { error: hint }],
    ['60,000', { error: hint }],
    ['1000001', { error: hint }],
  ])('reads %s as %o, a plain whole number of tokens only', (input, result) => {
    expect(parseThreshold('messageTokens', input)).toEqual(result);
  });
});
