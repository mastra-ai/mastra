---
'@mastra/core': patch
---

Fixed `session.respondToToolSuspension()` resolving as if the answer was delivered when the resume failed before its run started. It now resolves to a result, so callers that answer from code (webhooks, chat integrations) can keep the answer and try again. Fixes [#32464](https://github.com/mastra-ai/mastra/issues/32464).

```ts
const result = await session.respondToToolSuspension({ toolCallId, resumeData });
if (!result.accepted && result.reason === 'resume_failed' && result.retryable) {
  // The prompt is still open: answer again later.
}
```

The result is `{ accepted: true }`, `{ accepted: false, reason: 'no_pending_suspension' }`, or `{ accepted: false, reason: 'resume_failed', error, retryable }`. The `error` event for a failed answer now includes its `runId` and `toolCallId`, and `agent_start` includes the `runId` of the run that started.
