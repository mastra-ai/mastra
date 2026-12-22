import type { WorkItemStartersResponse } from '@mastra/client-js';

import type { BoardInfo } from '../card/board-flow';
import { StarterCard } from './starter-card';
import { starterPrompts } from './starter-prompts';

export interface NewSessionStartersProps {
  /** The project's default board: starters speak of its phases and the choices its triage leaves. */
  board: BoardInfo;
  /** What the server counted on that board for each starter. */
  counts: WorkItemStartersResponse;
  /** When the counts were read, in milliseconds since the epoch: how long a review has waited is counted to it. */
  countedAt: number;
}

/** The starters a new session offers: what waits on the board, each sending a prompt to the composer. */
export function NewSessionStarters({ board, counts, countedAt }: NewSessionStartersProps) {
  const starters = starterPrompts({ board, starters: counts, now: new Date(countedAt) });
  if (starters.length === 0) return null;
  return (
    <ul aria-label="Start from the board" className="m-0 grid list-none grid-cols-2 gap-0.5 p-0 md:grid-cols-6">
      {starters.map((starter, index) => (
        <StarterCard key={starter.kind} starter={starter} index={index} count={starters.length} />
      ))}
    </ul>
  );
}
