---
'@mastra/factory': minor
---

A host without an agent controller or source-control sessions can now serve the sidebar's session rows and session activity routes, so its sidebar and its board's cards show each session working, waiting or idle instead of an unknown status.

Mount `SessionRowRoutes` with the host's sessions and a `liveness` port in place of the controller's live sessions, active runs and auth switch. Both reads come from the same facts, so a card's marker on the board always matches its row in the sidebar. A session row needs only an id, its owner, title, visibility and last update; branch, repository and setup time are optional, and `origin` says who started a session that has no branch. A host whose sessions are single threads matches cards to them by thread with `cardSessionKey: 'threadId'`. `liveness.read` is called once per request and may answer asynchronously: `running` names the sessions with a run going, and `parked` the sessions waiting on a person's answer. Hosts whose runs never wait on a person leave out `parked`.

```ts
import { ProjectSessions } from '@mastra/factory/routes/project-sessions';
import { SessionRowRoutes } from '@mastra/factory/routes/session-rows';

new SessionRowRoutes({
  auth,
  projects,
  workItems,
  boards,
  projectSessions: async scope => new ProjectSessions(await listThreadSessions(scope), { cardSessionKey: 'threadId' }),
  liveness: {
    read: async ({ seen, cardSessionIds }) =>
      threadLiveness([...seen.sessions.map(session => session.sessionId), ...cardSessionIds]),
  },
}).routes();
```

`GET /web/factory/projects/:id/session-activity` also answers `sessionStatuses`: each session's own status, by the id its row goes by, for the sessions the reader sees that are neither idle nor done. A host whose sidebar lists its own sessions reads them there, so its rows and the board's cards come from the same answer.

The deployed Factory's rows and statuses are unchanged.
