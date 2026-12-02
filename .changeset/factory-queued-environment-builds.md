---
'@mastra/factory': minor
'@mastra/platform-workspace': minor
---

Factory environment builds can run from a host's task queue instead of in the request that starts them.

- `QueuedEnvironmentBuilds` enqueues a start task and a status-check task per build; any replica picks them up, and no process keeps a build in memory. Hosts choose which trigger a save or push starts, and can queue a build for any trigger.
- Pass `schedules` (a project-scoped `ScheduleService`) to keep the build schedule in host storage; scheduled fires that find the repositories and inputs unchanged record the skip with reason `unchanged`.
- `builds.history(projectId)` lists the environment's builds from the sandbox, newest first, with secrets redacted.
- `@mastra/platform-workspace`: Platform sandbox builds are read on every call rather than from a per-process cache. Platform keeps no build history of its own, since template builds are shared by the whole environment.
