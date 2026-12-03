---
'@mastra/server': patch
---

Fixed failed model calls sending the whole model request to clients. When a model call failed, the error streamed to clients carried the raw provider error, including the provider URL, the stack and the full request body: system prompt, conversation and tool definitions. Every error the server streams now uses the same form a failed run saves in thread history: `name` and `message`, plus whichever of these the error has: Mastra error `id`/`domain`/`category`, a tool error's own `code`, `isRetryable`, and the provider's `statusCode`, `responseBody`, `requestId`, `modelId`, `codes` and `reason`. Every field after `message` is optional. This covers `error` and `tool-error` chunks, a sub-agent's errors nested in `tool-output`, workflow and background-task chunks, failed tool calls in `finish` steps, a failed workflow's `workflow-finish`, and a sub-agent tool failure on the agent controller stream. String errors are sent unchanged. A tool's own values in `tool-output` and `workflow-step-output` are sent as written, whatever their shape.

If your client read `url`, `requestBodyValues`, `responseHeaders`, `stack`, `cause` or `details` from a streamed error, read `statusCode`, `responseBody`, `requestId`, `modelId` and `codes` instead. The raw error is still available on the server, for example in the agent's `onError` callback.

`@mastra/server` now requires `@mastra/core >=1.88.0-0 <2.0.0-0`. Core forwards a durable sub-agent's errors as plain data with their stack, and from this release it turns them into this form; the server can't tell them apart from a tool's own values. Upgrade `@mastra/core` together with `@mastra/server`, to `1.88.0` or newer. The `1.88.0-alpha.0` prerelease predates this fix.

```ts
// Before
const { url, requestBodyValues } = chunk.payload.error;

// After
const { statusCode, responseBody, requestId, modelId, codes } = chunk.payload.error;
```
