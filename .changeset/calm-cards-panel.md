---
'@mastra/playground-ui': minor
---

Factory cards now say why their board run gave up on them. A card whose phase run failed shows the run's reason (for example "Agent run ended in error") in place of the generic failure, and card activity shows "Needed attention" entries with their reason. The card panel takes an `automation` section from its host:

```tsx
import { useWorkItemRunStateQuery } from '@mastra/react/hooks/factory';

// The host's own component: the panel only places what the host returns.
function Automation({ item }: { item: WorkItem }) {
  const { data: runState } = useWorkItemRunStateQuery(item.githubProjectId, item.id);
  return runState ? <p>{runState.reason ?? runState.state}</p> : null;
}

const host: CardPanelHost = {
  // ...the host's other members
  cardRunState: item => <Automation item={item} />,
};
```
