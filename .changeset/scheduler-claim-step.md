---
'@mastra/core': minor
---

Added `claimDueSchedules` and `claimScheduleFire` to `@mastra/core/workflows`. They run one scheduler tick (list due schedules, advance each with a compare-and-swap) without the `Scheduler` timer loop, so hosts can drive ticks from an external cron calling an HTTP route.
