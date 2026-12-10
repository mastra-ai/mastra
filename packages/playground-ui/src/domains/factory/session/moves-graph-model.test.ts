import { describe, expect, it } from 'vitest';

import { movesGraph } from './moves-graph-model';

const minute = 60_000;
const now = Date.parse('2026-07-10T12:00:00.000Z');
const at = (minutes: number) => new Date(now - minutes * minute).toISOString();
const phases = [
  { id: 'plan', name: 'Plan' },
  { id: 'build', name: 'Build', working: true },
];

describe('movesGraph', () => {
  it('sizes each stay by how long it lasted and marks working phases', () => {
    const { lanes, stays } = movesGraph(
      [
        { stage: 'plan', enteredAt: at(90), exitedAt: at(30) },
        { stage: 'build', enteredAt: at(30) },
      ],
      phases,
      now,
    );

    expect(lanes).toEqual(['plan', 'build']);
    expect(stays.map(({ start, width, working }) => [start, width, working])).toEqual([
      [0, expect.closeTo(2 / 3), false],
      [expect.closeTo(2 / 3), expect.closeTo(1 / 3), true],
    ]);
  });

  it('puts stages the board no longer has after its own phases', () => {
    const { lanes } = movesGraph(
      [
        { stage: 'gone', enteredAt: at(60), exitedAt: at(40) },
        { stage: 'build', enteredAt: at(40), exitedAt: at(20) },
        { stage: 'plan', enteredAt: at(20) },
      ],
      phases,
      now,
    );

    expect(lanes).toEqual(['plan', 'build', 'gone']);
  });

  it('spreads stays evenly when no time has passed', () => {
    const { stays } = movesGraph(
      [
        { stage: 'plan', enteredAt: at(0), exitedAt: at(0) },
        { stage: 'build', enteredAt: at(0) },
      ],
      phases,
      now,
    );

    expect(stays.map(({ start, width }) => [start, width])).toEqual([
      [0, 0.5],
      [0.5, 0.5],
    ]);
  });

  it('draws a card resting in an end state as the moment it got there', () => {
    const { stays } = movesGraph(
      [
        { stage: 'build', enteredAt: at(60), exitedAt: at(30) },
        { stage: 'done', enteredAt: at(30) },
      ],
      [...phases, { id: 'done', name: 'Done', terminal: true }],
      now,
    );

    expect(stays.map(({ start, width, ended }) => [start, width, ended])).toEqual([
      [0, 1, false],
      [1, 0, true],
    ]);
  });

  it('folds a wait far longer than the rest of the history', () => {
    const { stays, ticks } = movesGraph(
      [
        { stage: 'plan', enteredAt: at(1000), exitedAt: at(100) },
        { stage: 'build', enteredAt: at(100) },
      ],
      phases,
      now,
    );

    expect(stays.map(({ start, width, folded }) => [start, width, folded])).toEqual([
      [0, expect.closeTo(0.2), true],
      [expect.closeTo(0.2), expect.closeTo(0.8), false],
    ]);
    expect(ticks.every(tick => tick.at >= 0.2)).toBe(true);
  });

  it('maps a point on the graph back to the real time, across a folded wait', () => {
    const { timeAt } = movesGraph(
      [
        { stage: 'plan', enteredAt: at(1000), exitedAt: at(100) },
        { stage: 'build', enteredAt: at(100) },
      ],
      phases,
      now,
    );

    expect(timeAt(0)).toBeCloseTo(Date.parse(at(1000)), -3);
    expect(timeAt(0.1)).toBeCloseTo(Date.parse(at(550)), -3);
    expect(timeAt(0.2)).toBeCloseTo(Date.parse(at(100)), -3);
    expect(timeAt(0.6)).toBeCloseTo(Date.parse(at(50)), -3);
    expect(timeAt(1)).toBeCloseTo(now, -3);
  });

  it('keeps waits in working phases at their real length', () => {
    const { stays } = movesGraph(
      [
        { stage: 'build', enteredAt: at(1000), exitedAt: at(100) },
        { stage: 'plan', enteredAt: at(100) },
      ],
      phases,
      now,
    );

    expect(stays.map(({ width, folded }) => [width, folded])).toEqual([
      [expect.closeTo(0.9), false],
      [expect.closeTo(0.1), false],
    ]);
  });

  it('puts a few round times under the stays', () => {
    const { ticks } = movesGraph([{ stage: 'build', enteredAt: at(90) }], phases, now);

    expect(ticks.length).toBeGreaterThan(1);
    expect(ticks.length).toBeLessThanOrEqual(4);
    expect(ticks.every(tick => tick.at >= 0 && tick.at <= 1 && tick.label.length > 0)).toBe(true);
  });
});
