import { Txt } from '@/ds/components/Txt';

/** The agent has no memory configuration to show. */
export function AgentMemoryConfigEmpty() {
  return (
    <Txt variant="caption" tone="muted">
      No memory configuration available
    </Txt>
  );
}
