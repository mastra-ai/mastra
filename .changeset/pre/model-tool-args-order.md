---
'@mastra/core': patch
---

Fixed earlier tool calls being sent back to the model with their arguments in a different key order than the model wrote. Core sorted the keys alphabetically and then into the tool's schema order, and durable agents also loaded saved messages with sorted keys. Core now sends arguments in the order it has them. Tool results are still sorted.

If you use Postgres, MySQL, Oracle, Spanner or Upstash, upgrade `@mastra/pg`, `@mastra/mysql`, `@mastra/oracledb`, `@mastra/spanner` or `@mastra/upstash` together with this version. Older versions return the arguments of a resumed run in a different order.
