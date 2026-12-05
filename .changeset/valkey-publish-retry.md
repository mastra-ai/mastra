---
'@mastra/valkey-streams': patch
---

Valkey Streams now retries a publish that fails with a dropped connection, a timeout, or a `LOADING` reply after a restart, instead of losing the event. Retries run for up to `publishRetryBudgetMs` (default 120000) and then throw `PublishRetryBudgetExhaustedError`. This matches `@mastra/redis-streams`.
