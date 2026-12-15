---
'@mastra/factory': minor
---

Hosts that mount only some of Factory's routes can now serve the new session page's starters and activity. `DraftPageRoutes` serves `GET /web/factory/projects/:factoryProjectId/work-items/starters` and `GET /web/factory/projects/:factoryProjectId/work-items/activity` on its own, without the rest of the work item routes:

```ts
import { DraftPageRoutes } from '@mastra/factory/routes/draft-page';

const routes = [
  ...new BoardCatalogRoutes({ auth, projects, boards }).routes(),
  ...new DraftPageRoutes({ auth, projects, workItems, boards }).routes(),
];
```

Deployed Factory serves both routes as before.
