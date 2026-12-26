---
'@mastra/valkey-streams': patch
---

Fixed events getting lost while Valkey fails over, which could leave a finished run looking stuck. Publishing now retries failover replies such as `READONLY` and `MOVED` until `publishRetryBudgetMs` runs out, as it does for dropped connections.
