import { NewSessionStart } from '@mastra/playground-ui/domains/factory';
import { useNewSessionStarters } from '@mastra/react/hooks/factory';

export function StarterBoard({ factoryId }: { factoryId: string }) {
  // Nothing to start from until the counts and the default board are read, or from a server too old to count them.
  const starters = useNewSessionStarters(factoryId);
  return starters ? <NewSessionStart.Starters {...starters} /> : null;
}
