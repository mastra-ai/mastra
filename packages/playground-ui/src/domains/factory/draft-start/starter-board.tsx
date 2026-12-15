import type { WorkItemStartersResponse } from '@mastra/client-js';

import type { BoardInfo } from '../card/board-flow';
import { StarterCard } from './starter-card';
import { starterPrompts } from './starter-prompts';

export interface StarterBoardProps {
  /** The project's default board, whose phases the starters name. */
  board: BoardInfo | undefined;
  /** How many cards wait behind each starter: `workItemStartersQueryOptions` from `@mastra/react`. */
  starters: WorkItemStartersResponse;
  /** When the counts were read, which dates the starter for stale cards. */
  now: Date;
}

/**
 * What a new session could start on, from the project's board: each starter counts its cards, and choosing
 * one sends its prompt. Draws nothing while the board has nothing to suggest. Mount it inside the session's
 * chat providers, as `DraftStart`'s `starters`.
 */
export function StarterBoard({ board, starters, now }: StarterBoardProps) {
  const prompts = starterPrompts({ board, starters, now });
  if (prompts.length === 0) return null;
  return (
    <ul aria-label="Start from the board" className="m-0 grid list-none grid-cols-2 gap-0.5 p-0 md:grid-cols-6">
      {prompts.map((starter, index) => (
        <StarterCard key={starter.kind} starter={starter} index={index} count={prompts.length} />
      ))}
    </ul>
  );
}
