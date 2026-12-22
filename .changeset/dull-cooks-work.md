---
'@mastra/client-js': patch
---

Pass `withRunStatus: true` to `session.subscribe()` to receive `run_status` events from a remote AgentController session. Existing subscriptions keep their default behavior.
