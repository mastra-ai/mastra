---
'@mastra/platform': minor
---

Added `project.getDatasetsStorage()` and `project.getExperimentsStorage()`, storage domains that store your own Mastra app's datasets and experiments in a Mastra platform project. Add both to a composite store, and your app's datasets manager, `startExperiment`, and Studio work as with a local store, while the rows live in the project where your team sees them.

```ts
import { MastraProject } from '@mastra/platform';

const project = new MastraProject();

export const mastra = new Mastra({
  storage: new MastraCompositeStore({
    id: 'storage',
    default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
    domains: { datasets: project.getDatasetsStorage(), experiments: project.getExperimentsStorage() },
  }),
});
```

Platform failures throw `PlatformDatasetsStorageError` with the failed call, status, and whether repeating it is safe. Calls are retried only when that can't duplicate a write. Large imports are sent in chunks of up to 500 items, and a failure partway through throws `PlatformDatasetsStorageBatchError` with how many items were saved.
