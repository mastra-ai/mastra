---
'@mastra/react': minor
---

Added the Factory board settings and routing reads that `@mastra/playground-ui` used to make, so your app loads them and passes the results to the components.

**New in `@mastra/react/hooks/factory`**

- Query options for each read, used by the hooks and by route loaders: `reroutePreviewQueryOptions`, `intakeOrderQueryOptions`, `notRoutedQueryOptions`, `skippedRulesQueryOptions`, `intakeDryRunQueryOptions`, `intakeTestQueryOptions` and `factorySkillsQueryOptions`
- Screen hooks that return the `status`, `data` and `actions` a screen takes, so every app composes a screen the same way: `useBoardSettingsScreen` (`BoardCanvas`), `useBoardRoutingScreen` (`RoutingPage` and its Not routed card), `useIntakeRuleFocus` (`RulePanel`), `useIntakeTestFocus` (`TestPanel`) and `useBoardPhaseRunners` (`PhasePanel`'s `runners`)
- `useUnsavedEdits` tracks an editor's unsaved edits for your router's navigation blocker, and asks before the tab reloads or closes
- `useIntakeRouteWriter` sends a rule's writes and answers with the rules they leave, for `RulePanel`'s `onWrite`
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
