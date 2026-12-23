import { describe, expect, it } from 'vitest';

import { filterBySearch, rankBySearch, scoreSearch } from './search-score';

const rank = (names: string[], query: string) => rankBySearch(names, query, name => name);

describe('scoreSearch', () => {
  it('ranks a name starting with the query above one that only contains it', () => {
    expect(rank(['mothership', 'shipyard'], 'ship')).toEqual(['shipyard', 'mothership']);
  });

  it('ranks a word start inside a prefixed value above a match inside a word', () => {
    expect(rank(['project mothership p1', 'project shipyard p2'], 'ship')).toEqual([
      'project shipyard p2',
      'project mothership p1',
    ]);
  });

  it('orders exact, text start, whole word, word start, then inside a word', () => {
    const names = ['relationship', 'big shipyard', 'big ship', 'shipping', 'ship'];
    expect(rank(names, 'ship')).toEqual(['ship', 'shipping', 'big ship', 'big shipyard', 'relationship']);
  });

  it('reads a word followed by a space or punctuation as a whole word', () => {
    expect(rank(['big shipyard', 'big ship deck'], 'ship')).toEqual(['big ship deck', 'big shipyard']);
    expect(rank(['big shipyard', 'big ship/deck'], 'ship')).toEqual(['big ship/deck', 'big shipyard']);
  });

  it('reads camelCase humps and letter/digit changes as word starts', () => {
    expect(rank(['payloadwork', 'agentWork'], 'work')).toEqual(['agentWork', 'payloadwork']);
    expect(rank(['x312', 'build12'], '12')).toEqual(['build12', 'x312']);
  });

  it('requires every term, in any order', () => {
    expect(scoreSearch('weather agent', 'agent weather')).toBeGreaterThan(0);
    expect(scoreSearch('weather workflow', 'weather agent')).toBe(0);
  });

  it('ignores case and accents', () => {
    expect(scoreSearch('Café Réglages', 'cafe reglages')).toBeGreaterThan(0);
  });

  it('matches everything at full score for an empty query', () => {
    expect(scoreSearch('anything', '   ')).toBe(1);
  });

  it('ranks a row whose own text answers one word above a row found only through keywords for all of them', () => {
    const mothership = scoreSearch('mothership', 'ship agent', ['reagent']);
    const billing = scoreSearch('Billing', 'ship agent', ['ship', 'agent']);
    expect(mothership).toBeGreaterThan(billing);
    expect(billing).toBeGreaterThan(0);
  });

  it('ranks a row whose own text matches one word above a row found only through keywords', () => {
    const mothership = scoreSearch('Mothership', 'ship weather', ['Openweather forecasts']);
    const forecast = scoreSearch('Forecast', 'ship weather', ['ship weather']);
    expect(mothership).toBeGreaterThan(forecast);
    expect(forecast).toBeGreaterThan(0);
  });

  it('keeps a row found only through a keyword, below any row whose own text matches', () => {
    expect(scoreSearch('Billing', 'ship', ['ship'])).toBeGreaterThan(0);
    expect(scoreSearch('mothership', 'ship')).toBeGreaterThan(scoreSearch('Billing', 'ship', ['ship']));
  });

  it('breaks ties toward the earlier match, then the shorter text', () => {
    expect(rank(['the ship deck', 'ship deck'], 'deck')).toEqual(['ship deck', 'the ship deck']);
    expect(rank(['ship yard and dock', 'ship yard'], 'ship')).toEqual(['ship yard', 'ship yard and dock']);
  });
});

describe('rankBySearch', () => {
  it('keeps the given order among equal matches and drops non-matches', () => {
    expect(rank(['beta ship', 'alpha ship', 'gamma'], 'ship')).toEqual(['beta ship', 'alpha ship']);
  });
});

describe('filterBySearch', () => {
  it('keeps the matches in the order given, whatever their rank', () => {
    expect(filterBySearch(['mothership', 'billing', 'shipyard'], 'ship', name => name)).toEqual([
      'mothership',
      'shipyard',
    ]);
  });

  it('matches every word anywhere, and finds a row through its keywords', () => {
    const rows = [
      { name: 'Weather agent', description: 'Reports the forecast' },
      { name: 'Billing', description: 'Charges for the weather API' },
    ];
    expect(filterBySearch(rows, 'agent weather', row => row.name).map(row => row.name)).toEqual(['Weather agent']);
    expect(
      filterBySearch(
        rows,
        'api',
        row => row.name,
        row => [row.description],
      ).map(row => row.name),
    ).toEqual(['Billing']);
  });

  it('keeps every item for an empty query', () => {
    expect(filterBySearch(['b', 'a'], ' ', name => name)).toEqual(['b', 'a']);
  });
});
