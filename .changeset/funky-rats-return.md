---
'@mastra/react': minor
---

Added `useBoardModelPacks(factoryProjectId)`, which reads the model packs a Factory board phase may name and the default one. It reads the same query as `useBoardCatalog`, so using both sends one request. `modelPacks` is empty when the project's work-item runs share no pack set, and undefined when the server serves no phase packs.

```tsx
const { data } = useBoardModelPacks(projectId);
const packs = data?.modelPacks ?? [];
```
