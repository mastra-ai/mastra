---
'@mastra/react': minor
---

Added hooks that read what a Factory new session shows, so any host can show its starters and activity band.

- `useNewSessionStarters(factoryProjectId)` reads the project's default board and what it counts for the starters.
- `useFactoryActivity(factoryProjectId, depth)` reads when cards came in and shipped, when automated runs started, and how many cards have a session working or waiting, over the last `'week'` or `'month'`.

```tsx
const starters = useNewSessionStarters(factoryId); // { board, counts, countedAt } once read
const { cardTimes, runStarts, runsStatus, live } = useFactoryActivity(factoryId, 'week');
```
