---
'@mastra/factory': patch
---

Hosts that mount only the board routes now serve a new session's starters and activity band. `BoardLiveStateRoutes` answers `GET /web/factory/projects/:id/work-items/starters` and `GET /web/factory/projects/:id/work-items/activity`, which before only `WorkItemRoutes` served. On Mastra Platform, which mounts the board routes alone, both reads answered 404, so a new session showed no starters and no activity.
