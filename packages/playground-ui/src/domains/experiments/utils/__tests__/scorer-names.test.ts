import { describe, expect, it } from 'vitest';
import { scorerNameOf, scorerNamesById } from '../scorer-names';

describe('scorerNameOf', () => {
  it('names the scorer by its name', () => {
    expect(scorerNameOf({ scorerId: 'scorer-7f3a', scorer: { id: 'scorer-7f3a', name: 'Answer relevance' } })).toBe(
      'Answer relevance',
    );
  });

  it('falls back to the id when the score has no scorer', () => {
    expect(scorerNameOf({ scorerId: 'scorer-7f3a' })).toBe('scorer-7f3a');
  });

  it('falls back to the id when the scorer name is empty', () => {
    expect(scorerNameOf({ scorerId: 'scorer-7f3a', scorer: { id: 'scorer-7f3a', name: '' } })).toBe('scorer-7f3a');
  });
});

describe('scorerNamesById', () => {
  it('maps each scorer id to its on-screen name', () => {
    const names = scorerNamesById([
      { scorerId: 'scorer-7f3a', scorer: { id: 'scorer-7f3a', name: 'Answer relevance' } },
      { scorerId: 'scorer-7f3a', scorer: { id: 'scorer-7f3a', name: 'Answer relevance' } },
      { scorerId: 'toxicity' },
    ]);

    expect([...names]).toEqual([
      ['scorer-7f3a', 'Answer relevance'],
      ['toxicity', 'toxicity'],
    ]);
  });
});
