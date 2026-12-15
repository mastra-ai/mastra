import { useNewSessionStarters } from '@mastra/react/hooks/factory';
import { starterPrompts } from '../../../factory/starterPrompts';
import { StarterCard } from './StarterCard';

export function StarterBoard({ factoryId }: { factoryId: string }) {
  // Nothing to start from until the counts and the default board are read, or from a server too old to count them.
  const read = useNewSessionStarters(factoryId);
  if (!read) return null;
  const starters = starterPrompts({ board: read.board, starters: read.counts, now: new Date(read.countedAt) });
  if (starters.length === 0) return null;
  return (
    <ul aria-label="Start from the board" className="m-0 grid list-none grid-cols-2 gap-0.5 p-0 md:grid-cols-6">
      {starters.map((starter, index) => (
        <StarterCard key={starter.kind} starter={starter} index={index} count={starters.length} />
      ))}
    </ul>
  );
}
