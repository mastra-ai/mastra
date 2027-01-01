---
'@mastra/core': patch
---

Fixed thread runs whose end could not be published being dropped without a trace. When the pubsub rejects the event that ends a run on its thread (for example a Redis failover that outlasts the publish retries), the agent's logger now warns with the run ID, the event type and the error. Before, subscribers kept waiting for a run that had already ended and nothing said why. Fixes [#32977](https://github.com/mastra-ai/mastra/issues/32977).
