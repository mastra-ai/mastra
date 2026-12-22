---
'@mastra/code-sdk': minor
'mastracode': minor
---

Recurring schedules created with `/schedules` or the agent's schedule tools now survive restarts. They keep their ID, cadence, source and paused state in Mastra's schedule storage, on both LibSQL and PostgreSQL.

- Schedules run only while their thread is selected. Fires missed while Mastra Code is closed or on another thread aren't replayed.
- When several windows have the same thread open, each fire is delivered at most once. If the window that claimed a fire exits before delivering it, the schedule continues at the next boundary.
- Deleting a thread deletes its schedules.
- Schedules that read a prompt file or run a script run only on the device where they were created.
- `create`, `list`, `pause`, `resume` and `delete` on the `threadScheduler` returned by `createMastraCode` now return promises.
