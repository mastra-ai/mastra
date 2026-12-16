---
'@mastra/core': patch
---

Fixed agent schedules that were already due at startup being dropped. The scheduler's first tick could fire them before the agent-schedule worker had subscribed, so one-off schedules were marked completed without running and recurring ones skipped an occurrence. The agent-schedule worker now starts before the scheduler, both in `startWorkers()` and when scheduling starts lazily. See [#32666](https://github.com/mastra-ai/mastra/issues/32666).
