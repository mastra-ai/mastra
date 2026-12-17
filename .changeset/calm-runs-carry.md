---
'@mastra/core': patch
---

Fixed resuming a durable or evented agent's run in another process when the agent has a `requestContextSchema`. The resume no longer checks the schema again, so a resume that sends only new keys works there too, as it already did in the process that started the run. That resume also reads `defaultOptions` once, with the run's request-context values, instead of twice without them.

```ts
await durableAgent.resumeStream(
  { approved: true },
  { runId, toolCallId, requestContext: new RequestContext([['token', 't-1']]) },
);
// The run keeps `tenant` from its start; the tool sees `tenant` and `token`.
```
