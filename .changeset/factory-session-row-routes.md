---
'@mastra/factory': minor
---

Any host can serve the session rows and session activity routes without an agent controller or source-control sessions. Mount `SessionRowRoutes` with the host's sessions and `runs`, which says where the host's runs are. A host such as Mastra Platform now shows each session as working, waiting or idle instead of unknown.

```ts
import { ProjectSessions } from '@mastra/factory/routes/project-sessions';
import { SessionRowRoutes } from '@mastra/factory/routes/session-rows';
import { leasedThreadRuns } from '@mastra/factory/session/session-runs';

new SessionRowRoutes({
  auth,
  projects,
  workItems,
  boards,
  projectSessions: async scope => new ProjectSessions(await listThreadSessions(scope), { cardSessionKey: 'threadId' }),
  runs: {
    sharedResource: factoryProjectId => `factory:${factoryProjectId}`,
    runs: leasedThreadRuns(pubsub),
    workflows: () => storage.getStore('workflows'),
  },
}).routes();
```

- `runs.runs` answers which threads have a run in progress. `leasedThreadRuns(pubsub)` reads each thread's lease, so it finds runs on other instances. `processSessionRuns()` lists the runs of the current process and the runs suspended in its Mastra storage, as the deployed Factory does.
- A session row needs only an id, its owner, title, visibility and last update. Branch, repository and setup time are optional. `origin` says who started a session that has no branch.
- A host whose sessions are single threads matches cards to them by thread with `cardSessionKey: 'threadId'`.
- `SessionRowRoutes` replaces `buildSessionRowRoutes()`.
