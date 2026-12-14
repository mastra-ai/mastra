---
'@mastra/core': minor
---

Fixed durable agent `generate()` calls so they behave like regular `generate()` calls.

**Provider call:** durable and evented `generate()` now calls the provider's non-streaming method on every step, as a regular agent does. Providers and proxies that only serve non-streaming replies now work on these engines. A run that another worker recovers keeps the method it started with. `stream()` still streams.

**Reconnect by run ID:** a durable `generate()` run now stays readable by run ID for `cleanupTimeoutMs` (30 seconds by default) after it returns, like `stream()` runs and regular `generate()` runs. Before, its run log was cleared on return, so a caller whose request dropped couldn't read the answer.

```ts
const result = await agent.generate('Summarize the report');

// Within the cleanup window, from any process that shares the PubSub and cache
const { output } = await agent.observe(result.runId);
const replayed = await output.getFullOutput();
```
