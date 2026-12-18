---
'@mastra/redis-streams': patch
---

Fixed `publishRetryBudgetMs: 0` rejecting every publish before it was sent. `0` now makes one attempt and never retries.

Also:

- `new RedisStreamsPubSub()` now throws when `publishRetryBudgetMs` is `NaN`, `Infinity`, negative or above `2147483647`. Those values used to turn into a 1 ms budget, which rejected publishes that were about to succeed.
- A publish whose budget is shorter than the wait between attempts now rejects at the budget instead of up to 250 ms later.
