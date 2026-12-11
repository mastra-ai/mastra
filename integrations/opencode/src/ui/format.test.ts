import { describe, expect, it } from 'vitest';
import {
  activityText,
  failureHint,
  formatThreshold,
  formatTokens,
  modelText,
  parseThreshold,
  recentActivity,
  recordLine,
  relativeTime,
} from './format.js';

// The formatters both UIs share. The TUI's and the desktop's hint wording is tested with each
// part (src/tui/format.test.ts, src/gui/format.test.ts); threshold stepping and the toast filter
// in src/tui/commands.test.ts.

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

describe('models', () => {
  it('says when a model is not resolved yet', () => {
    expect(modelText('')).toBe('set on first use');
    expect(modelText('openai/gpt-luna')).toBe('openai/gpt-luna');
  });

  it('names the setting of the role that failed, or both', () => {
    expect(failureHint('observer')).toBe('To use another model, set agents.observer.model in opencode.json.');
    expect(failureHint('reflector')).toBe('To use another model, set agents.reflector.model in opencode.json.');
    expect(failureHint(undefined)).toBe(
      'To use another model, set agents.observer.model or agents.reflector.model in opencode.json.',
    );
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
    expect(activityText({ at: 1, kind: 'fork', text: '' })).toBe('Session forked');
    expect(activityText({ at: 1, kind: 'fork', text: 'Forked; memory copied' })).toBe('Forked; memory copied');
  });

  it('lists the newest entries first', () => {
    const entries = [1, 2, 3, 4].map(at => ({ at, kind: 'observation' as const, text: `#${at}` }));
    expect(recentActivity(entries, 2).map(entry => entry.text)).toEqual(['#4', '#3']);
  });
});

describe('threshold input', () => {
  it('reads a bare number under 500 as thousands, as Mastra Code does, in both UIs', () => {
    expect(parseThreshold('messageTokens', '60')).toEqual({ value: 60_000 });
    expect(parseThreshold('messageTokens', '499')).toEqual({ value: 499_000 });
    // The desktop part once read numbers under 1000 as thousands.
    expect(parseThreshold('messageTokens', '500')).toHaveProperty('error');
    expect(parseThreshold('messageTokens', '6000')).toEqual({ value: 6_000 });
    expect(parseThreshold('messageTokens', 'lots')).toEqual({ error: 'Enter a value from 5k to 1M, such as 60k.' });
  });
});
