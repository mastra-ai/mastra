---
'@mastra/client-js': minor
'@mastra/react': minor
'@mastra/playground-ui': patch
---

Added a **Refresh intake** button to the Factory board toolbar. It asks every integration to re-read the project's intake sources now, update or close stale cards, and file items that have no card yet, so a board catches up when an event was dropped instead of waiting for the hourly sweep. The toast names any integration that couldn't refresh.

`@mastra/client-js` adds `factory.refreshIntake()` and the `IntakeRefreshResponse` type. `@mastra/react` adds `useRefreshIntake()`, and `useBoardContent()` returns a `refreshIntake` action for `BoardContent`:

```ts
const refresh = useRefreshIntake(factoryProjectId);
const { integrations } = await refresh.mutateAsync();
```
