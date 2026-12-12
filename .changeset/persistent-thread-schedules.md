---
'@mastra/code-sdk': minor
'mastracode': patch
---

Recurring `/schedules` and agent schedule tools now survive Mastra Code restarts. Schedules are saved per project, keep their ids, cadence, source, and paused state, and resume at the next clock boundary without replaying fires missed while closed. When several windows share a project, each boundary is delivered once. A restored script that is gone or no longer runnable stays on disk but does not load.
