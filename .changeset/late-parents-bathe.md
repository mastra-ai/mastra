---
'@mastra/react': minor
---

Added `useBoardAgents(factoryProjectId)`, which reads the agents a Factory board phase may name, the default agent first. It reads the same query as `useBoardCatalog`, so using both sends one request.

```tsx
const { data: agents } = useBoardAgents(projectId);
```
