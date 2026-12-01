---
'@mastra/factory': minor
---

Added standalone route classes for the board catalog (`BoardCatalogRoutes`), work items (`BoardWorkItemRoutes`) and live state (`BoardLiveStateRoutes`, for decisions and the run queue). They need only Factory storage, so a server other than Factory's own app can serve a Factory board. Factory's `WorkItemRoutes` now delegates to them.

Filing and moving cards go through the `boardEngine` the host supplies; without one those routes answer 503 before writing anything. Audit failures after a saved edit or deletion are logged, not returned as errors.

```ts
import { BoardCatalogRoutes } from '@mastra/factory/routes/board-catalog';
import { BoardLiveStateRoutes } from '@mastra/factory/routes/board-live-state';
import { BoardWorkItemRoutes } from '@mastra/factory/routes/board-work-items';

const deps = { auth, projects: storage.projects, workItems: storage.workItems, audit, boards };
const routes = [
  ...new BoardCatalogRoutes(deps).routes(),
  ...new BoardWorkItemRoutes({ ...deps, intakeEvaluator: 'route-list', boardEngine }).routes(),
  ...new BoardLiveStateRoutes(deps).routes(),
];
```
