---
'@mastra/factory': minor
---

A host without an agent controller or source-control sessions can now serve the sidebar's session rows and session activity routes, so its sidebar shows each session working, waiting or idle instead of an unknown status.

`sessionRowOperations` and `buildSessionRowRoutes` now take the host's sessions and a `liveness` port in place of the controller's live sessions, active runs and auth switch. A session row needs only an id, its owner, title, visibility and last update; branch, repository and setup time are optional, and `origin` says who started a session that has no branch. A host whose sessions are single threads matches cards to them by thread with `cardSessionKey: 'threadId'`. Hosts whose runs never wait on a person leave out `parked`.

```ts
import { ProjectSessions } from '@mastra/factory/routes/project-sessions';
import { buildSessionRowRoutes } from '@mastra/factory/routes/session-rows';

buildSessionRowRoutes({
  auth,
  resolveProject,
  workItems,
  boards,
  sessionCards,
  projectSessions: async scope => new ProjectSessions(await listThreadSessions(scope), { cardSessionKey: 'threadId' }),
  liveness: {
    running: async ({ seen, cardSessionIds }) =>
      runningThreads([...seen.sessions.map(session => session.sessionId), ...cardSessionIds]),
  },
});
```

The deployed Factory's rows and statuses are unchanged.
