---
'@mastra/react': minor
---

Added `useFactoryActivity(factoryProjectId, depth)` to `@mastra/react/hooks/factory`. It reads what a Factory's new session page shows in its activity band: when cards moved, when runs started, and how many sessions are working or waiting now. Live counts are `undefined` on hosts that don't serve session activity, such as Mastra Platform. `runStartsQueryOptions(factory, depth)` reads just the run starts.

```tsx
const activity = useFactoryActivity(factoryProjectId, activityDepth(period));
return <FactoryActivityBand period={period} onPeriodChange={setPeriod} data={activity} />;
```
