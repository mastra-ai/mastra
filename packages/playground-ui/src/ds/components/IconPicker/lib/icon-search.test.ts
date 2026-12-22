import { describe, expect, it } from 'vitest';
import { searchIcons } from './icon-search';

const names = ['rocket', 'magic-wand', 'bot'] as const;
const catalog = {
  rocket: { label: 'Rocket', keywords: ['launch', 'ship'] },
  'magic-wand': { label: 'Magic wand', keywords: ['ai', 'auto'] },
  bot: { label: 'Bot', keywords: ['robot', 'ai'] },
};

describe('searchIcons', () => {
  it('keeps every name for an empty or blank query', () => {
    expect(searchIcons(names, catalog, '')).toEqual(names);
    expect(searchIcons(names, catalog, '   ')).toEqual(names);
  });

  it('matches part of a label, ignoring case', () => {
    expect(searchIcons(names, catalog, 'ROCK')).toEqual(['rocket']);
  });

  it('matches a keyword', () => {
    expect(searchIcons(names, catalog, 'launch')).toEqual(['rocket']);
  });

  it('keeps catalog order when several match', () => {
    expect(searchIcons(names, catalog, 'ai')).toEqual(['magic-wand', 'bot']);
  });

  it('needs every word to match somewhere', () => {
    expect(searchIcons(names, catalog, 'magic auto')).toEqual(['magic-wand']);
    expect(searchIcons(names, catalog, 'magic launch')).toEqual([]);
  });

  it('finds nothing for an unknown word', () => {
    expect(searchIcons(names, catalog, 'zebra')).toEqual([]);
  });
});
