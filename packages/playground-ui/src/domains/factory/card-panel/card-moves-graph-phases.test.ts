import type { InstalledBoardInfo } from '@mastra/client-js';
import { describe, expect, it } from 'vitest';

import { cardMovesGraph, movesGraphPhases } from './card-moves-graph-phases';

const phase = (id: string, kind: 'resting' | 'working' | 'terminal') => ({
  id,
  name: id,
  title: id[0]?.toUpperCase() + id.slice(1),
  kind,
  nextPhases: [],
  transitions: [],
});

const work: InstalledBoardInfo = {
  id: 'work',
  name: 'Work',
  title: 'Work',
  initialPhase: 'intake',
  phases: [phase('intake', 'resting'), phase('execute', 'working'), phase('done', 'terminal')],
};

const at = (minute: number) => new Date(Date.UTC(2026, 11, 4, 12, minute)).toISOString();

describe('movesGraphPhases', () => {
  it('reads working and end states from the board even where the board draws its own stage art', () => {
    const phases = movesGraphPhases([{ stage: 'qa-old', enteredAt: at(0) }], work);

    expect(phases.map(({ id, kind, working, terminal }) => ({ id, kind, working, terminal }))).toEqual([
      { id: 'intake', kind: undefined, working: false, terminal: false },
      { id: 'execute', kind: undefined, working: true, terminal: false },
      { id: 'done', kind: undefined, working: false, terminal: true },
      { id: 'qa-old', kind: undefined, working: false, terminal: false },
    ]);
  });

  it('draws a card resting in Done as a moment', () => {
    const graph = cardMovesGraph(
      [
        { stage: 'intake', enteredAt: at(0), exitedAt: at(10) },
        { stage: 'execute', enteredAt: at(10), exitedAt: at(40) },
        { stage: 'done', enteredAt: at(40) },
      ],
      work,
      Date.parse(at(90)),
    );

    expect(graph.stays.at(-1)).toMatchObject({ ended: true, width: 0, start: 1 });
  });
});
