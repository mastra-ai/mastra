---
'@mastra/react': patch
---

Expose `useInterruptedPhases` for custom Factory boards. Pass the IDs of cards eligible for Retry:

```tsx
import { useInterruptedPhases } from '@mastra/react/hooks/factory';

function useCanRetryPhase(projectId: string, itemId: string, phase: string) {
  const interruptedPhases = useInterruptedPhases(projectId, [itemId]);
  return interruptedPhases.get(itemId) === phase;
}
```
