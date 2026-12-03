---
'@mastra/react': minor
---

Added the Factory board settings and routing reads that `@mastra/playground-ui` used to make, so your app loads them and passes the results to the components.

**New in `@mastra/react/hooks/factory`**

- Query options for each read, used by the hooks and by route loaders: `reroutePreviewQueryOptions`, `intakeOrderQueryOptions`, `notRoutedQueryOptions`, `skippedRulesQueryOptions`, `intakeDryRunQueryOptions`, `intakeTestQueryOptions` and `factorySkillsQueryOptions`
- `useIntakeRouteWriter` sends a rule's writes and answers with the rules they leave, for `RulePanel`'s `onWrite`
- `prefetchBoardSettings` and `prefetchBoardRouting` start every read of a board's settings or routing page on your `QueryClient`

```ts
import { prefetchBoardSettings } from '@mastra/react/hooks/factory';
import { boardCanvasPhasesRequest } from '@mastra/playground-ui/domains/factory';

prefetchBoardSettings(queryClient, client.getFactory(factoryId), {
  board: boardId,
  phases: boardCanvasPhasesRequest(boardId),
  test,
});
```
