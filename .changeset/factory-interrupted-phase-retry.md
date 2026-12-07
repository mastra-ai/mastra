---
'@mastra/factory': patch
'@mastra/playground-ui': patch
'@mastra/react': patch
---

Show interrupted Factory phase runs on board cards and let users retry a working phase the card already holds. For a multi-stage card, retrying keeps only the retried phase.

Custom boards can use `useInterruptedPhases` with the IDs of cards eligible for Retry:

```tsx
import { useInterruptedPhases } from '@mastra/react/hooks/factory';

function useCanRetryPhase(projectId: string, itemId: string, phase: string) {
  const interruptedPhases = useInterruptedPhases(projectId, [itemId]);
  return interruptedPhases.get(itemId) === phase;
}
```
