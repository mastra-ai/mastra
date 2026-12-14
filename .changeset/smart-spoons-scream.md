---
'@mastra/platform': minor
---

Added `project.datasets.storage`, which stores your own Mastra app's datasets and experiments in a Mastra platform project. Add both domains to a composite store, and your app's datasets manager, `startExperiment`, and Studio work as with a local store, while the rows live in the project where your team sees them.

```ts
const project = new MastraProject({ accessToken: process.env.MASTRA_PLATFORM_ACCESS_TOKEN });
const { datasets, experiments } = project.datasets.storage;

export const mastra = new Mastra({
  storage: new MastraCompositeStore({
    id: 'storage',
    default: new LibSQLStore({ id: 'local', url: 'file:./mastra.db' }),
    domains: { datasets, experiments },
  }),
});
```

Platform failures throw `PlatformDatasetsStorageError` with the failed call, status, and whether repeating it is safe. Calls are retried only when that can't duplicate a write. Large imports are sent in chunks of up to 500 items, and a failure partway through throws `PlatformDatasetsStorageBatchError` listing what was saved.
