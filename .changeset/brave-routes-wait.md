---
'@mastra/react': minor
---

Added the Factory board settings and routing reads that `@mastra/playground-ui` used to make, so your app loads them and passes the results to the components.

**New in `@mastra/react/hooks/factory`**

- Query options for each read, used by the hooks and by route loaders: `reroutePreviewQueryOptions`, `intakeOrderQueryOptions`, `notRoutedQueryOptions`, `skippedRulesQueryOptions`, `intakeDryRunQueryOptions`, `intakeTestQueryOptions` and `factorySkillsQueryOptions`
- Screen hooks that return the `status`, `data` and `actions` a screen takes, so every app composes a screen the same way: `useBoardSettingsScreen` (`BoardCanvas`), `useBoardRoutingScreen` (`RoutingPage` and its Not routed card), `useIntakeRuleFocus` (`RulePanel`), `useIntakeTestFocus` (`TestPanel`) and `useBoardPhaseRunners` (`PhasePanel`'s `runners`)
- `useUnsavedEdits` tracks an editor's unsaved edits, asks before the tab reloads or closes, and answers your router's navigation blocker with `blocksLeave(fromPage, toPage)`
- `useBoardSettingsScreen` reports a board the project hasn't installed as `status: 'missing'`
- The new query options keep their answer fresh for 15 to 60 seconds (`staleTime`), so a page doesn't refetch what its route loader just read, and their reads don't take the query's abort signal, so a loader's read outlives the page that started it
- `useIntakeRouteWriter` sends a rule's writes and answers with the rules as they read after them, for `RulePanel`'s `onWrite`. A failed write rejects; a failed read after writes that went through answers without `rules`, so they aren't sent twice
- `prefetchBoardSettings` and `prefetchBoardRouting` start every read of a board's settings or routing page on your `QueryClient`

```tsx
const screen = useBoardSettingsScreen(factoryId, { boardId, phases, phaseKey, focus, onDeleted });
if (screen.status === 'success') return <BoardCanvas {...screen.data} {...screen.actions} {...rest} />;
```

```ts
import { prefetchBoardSettings } from '@mastra/react/hooks/factory';
import { boardCanvasPhasesRequest } from '@mastra/playground-ui/domains/factory';

prefetchBoardSettings(queryClient, client.getFactory(factoryId), {
  board: boardId,
  phases: boardCanvasPhasesRequest(boardId),
  test,
});
```
