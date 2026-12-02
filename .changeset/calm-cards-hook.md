---
'@mastra/react': minor
---

Added `useWorkItemRunStateQuery(factoryProjectId, workItemId, enabled?)` and `factoryKeys.workItemRunState` for reading a Factory card's board run state. The query refreshes with the board's facts.

```tsx
const { data: runState } = useWorkItemRunStateQuery(projectId, card.id);
```
