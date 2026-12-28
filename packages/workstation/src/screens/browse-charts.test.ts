import { stripVTControlCharacters } from 'node:util';
import { describe, expect, it } from 'vitest';
import { themes } from '../theme.js';
import { activityPanel, conversationPanel, runsPanel } from './browse-charts.js';

const theme = themes.dark;
const plain = (lines: string[]) => lines.map(line => stripVTControlCharacters(line).trimEnd());
const at = (iso: string) => Date.parse(iso);

describe('browse charts', () => {
  it('charts activity spread over time, with the busiest stretch and the mix beside it', () => {
    const lines = plain(
      activityPanel(
        'activity',
        'threads',
        [
          { at: at('2026-12-10T09:00:00Z'), group: 'alice' },
          { at: at('2026-12-12T09:00:00Z'), group: 'alice' },
          { at: at('2026-12-12T09:30:00Z'), group: 'bob' },
          { at: at('2026-12-14T09:00:00Z'), group: 'alice' },
        ],
        120,
        theme,
      ),
    );
    expect(lines[0]).toMatch(/── activity ─+ 4 threads on this page ─/);
    expect(lines[1]).toMatch(/who\s+● alice 3\s+● bob 1/);
    expect(lines[2]).toMatch(/busiest 2 threads around 12-12 \d\d:\d\d/);
    expect(lines[4]).toMatch(/^09:00\s+09:00/);
  });

  it('shows a burst as its mix, not a flat chart, and draws nothing for one happening', () => {
    const second = at('2026-12-17T10:00:00Z');
    const lines = plain(
      activityPanel(
        'activity',
        'events',
        [
          { at: second, group: 'page-created' },
          { at: second + 10, group: 'page-created' },
          { at: second + 20, group: 'note-added' },
        ],
        120,
        theme,
        undefined,
        'what',
      ),
    );
    expect(lines).toHaveLength(3);
    expect(lines[1]).toMatch(/what\s+█+\s+● page-created 2\s+● note-added 1/);
    expect(lines[2]).toMatch(/when\s+all within a minute · newest/);
    expect(activityPanel('activity', 'events', [{ at: second, group: 'x' }], 120, theme)).toEqual([]);
  });

  it('draws a thread as a column per message and counts turns, words and tool calls', () => {
    const lines = plain(
      conversationPanel(
        [
          { role: 'user', length: 11, at: at('2026-12-17T10:00:00Z'), tools: 0 },
          { role: 'assistant', length: 550, at: at('2026-12-17T10:00:30Z'), tools: 2 },
          { role: 'user', length: 5, at: at('2026-12-17T10:02:00Z'), tools: 0 },
        ],
        120,
        theme,
      ),
    );
    expect(lines[0]).toContain('── conversation');
    expect(lines[1]).toMatch(/turns\s+● user 2\s+● assistant 1/);
    expect(lines[2]).toMatch(/length\s+~103 words · 2 tool calls/);
    expect(lines[3]).toMatch(/ran\s+2m/);
    // The long answer is the tallest column.
    expect(lines[1]!.slice(0, 3)).toBe(' █ ');
  });

  it('strips an importer’s runs into outcomes, oldest first, with what they changed', () => {
    const lines = plain(
      runsPanel(
        [
          { status: 'failed', at: 3, created: 0, updated: 0, removed: 0 },
          { status: 'succeeded', at: 1, created: 4, updated: 2, removed: 1, durationMs: 60_000 },
          { status: 'succeeded', at: 2, created: 0, updated: 3, removed: 0, durationMs: 30_000 },
        ],
        120,
        theme,
      ),
    );
    expect(lines[1]).toMatch(/outcomes ● ● ✕\s+67% succeeded/);
    expect(lines[2]).toMatch(/\+4 created  ~5 updated  −1 removed/);
    expect(lines[3]).toMatch(/typically 1m · longest 1m/);
  });
});
