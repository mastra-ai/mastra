import { describe, expect, it } from 'vitest';
import { compareModelReleaseDates, newestFirst } from './model-order';

const order = (models: { id: string; releaseDate?: string }[]) => newestFirst(models).map(m => m.id);

describe('newestFirst', () => {
  it('puts the latest release first, whatever the names say', () => {
    expect(
      order([
        { id: 'anthropic/claude-fable-5', releaseDate: '2026-06-07' },
        { id: 'anthropic/claude-opus-5-6', releaseDate: '2026-12-21' },
        { id: 'anthropic/claude-haiku-5-5', releaseDate: '2026-10-07' },
      ]),
    ).toEqual(['anthropic/claude-opus-5-6', 'anthropic/claude-haiku-5-5', 'anthropic/claude-fable-5']);
  });

  it("puts a model too new to have a date ahead of its family's dated ones", () => {
    expect(
      order([
        { id: 'anthropic/claude-opus-5-5', releaseDate: '2026-09-22' },
        { id: 'anthropic/claude-haiku-5-5', releaseDate: '2026-10-07' },
        { id: 'anthropic/claude-opus-5-6' },
      ]),
    ).toEqual(['anthropic/claude-opus-5-6', 'anthropic/claude-haiku-5-5', 'anthropic/claude-opus-5-5']);
  });

  it('keeps an undated model last when it is an older version, a snapshot, or of an unknown family', () => {
    expect(
      order([
        { id: 'openai/chat-latest' },
        { id: 'openai/gpt-5.4' },
        { id: 'openai/gpt-5.5-2026-04-23' },
        { id: 'openai/gpt-5.5', releaseDate: '2026-04-23' },
      ]),
    ).toEqual(['openai/gpt-5.5', 'openai/chat-latest', 'openai/gpt-5.5-2026-04-23', 'openai/gpt-5.4']);
  });

  it('without dates, keeps families together with their newest version first', () => {
    expect(
      order(
        ['claude-opus-4-8', 'claude-fable-5', 'claude-opus-5-6', 'claude-fable-5-2', 'claude-opus-5'].map(id => ({
          id,
        })),
      ),
    ).toEqual(['claude-fable-5-2', 'claude-fable-5', 'claude-opus-5-6', 'claude-opus-5', 'claude-opus-4-8']);
  });

  it('reads minor versions as decimals and long numbers as snapshot dates', () => {
    expect(order([{ id: 'grok-4.20' }, { id: 'grok-4.3' }])).toEqual(['grok-4.3', 'grok-4.20']);
    expect(order([{ id: 'kimi-k2-0905' }, { id: 'kimi-k2.5' }])).toEqual(['kimi-k2.5', 'kimi-k2-0905']);
  });
});

describe('compareModelReleaseDates', () => {
  it('orders newer releases first and leaves same-day releases tied', () => {
    expect(compareModelReleaseDates('2025-08-07', '2024-05-13')).toBeLessThan(0);
    expect(compareModelReleaseDates('2024-05-13', '2025-08-07')).toBeGreaterThan(0);
    expect(compareModelReleaseDates('2025-08-07', '2025-08-07')).toBe(0);
  });

  it.each([undefined, '', 'unknown'])('puts %s after a dated model', date => {
    expect(compareModelReleaseDates(date, '2025-08-07')).toBeGreaterThan(0);
    expect(compareModelReleaseDates('2025-08-07', date)).toBeLessThan(0);
    expect(compareModelReleaseDates(date, undefined)).toBe(0);
  });
});
