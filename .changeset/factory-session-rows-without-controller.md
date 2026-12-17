---
'@mastra/factory': minor
---

Session statuses no longer depend on the agent controller. Factory reads which sessions are running and which are waiting on someone directly from the agent runtime, so the sidebar, the board's cards and the session activity agree on every host.

- **Running:** a run holds its thread's lease while it runs.
- **Waiting:** a run that waits for an approval is stored as suspended.
- **Thread to session:** the host only maps each thread to its session.

Any host can serve the session rows and session activity routes. Mount `SessionRowRoutes` with the host's sessions and `runs`, which says where the host's runs are. A host without an agent controller or source-control sessions, such as Mastra Platform, now shows each session as working, waiting or idle instead of unknown.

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
- `sessionActivity()` from `@mastra/factory/session/session-row-view` takes `cardSessionIds` and `sessionStatuses` in place of `cards`. A host that mounts `SessionRowRoutes` doesn't call it.

`GET /web/factory/projects/:id/session-activity` also answers `sessionStatuses`. It maps each session the reader can see to its own status, by the id its row goes by, and leaves out idle and finished sessions. A host whose sidebar lists its own sessions can read statuses there, so its rows and the board's cards come from the same answer.

Changes in the deployed Factory:

- A session waiting for an approval shows as waiting after a restart and across instances, even before anyone opens it again.
- A suspended run that still holds its thread's lease is no longer listed in `runningSessionIds`. Its session still shows as waiting.
- A run that a session parked before its memory resource migration does not show the session as waiting, because no one can answer that run after the migration. Sessions created since the migration are not affected.
