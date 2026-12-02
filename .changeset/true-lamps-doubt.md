---
'@mastra/server': patch
---

Fixed failed model calls sending the whole model request to clients. When a model call failed, the error streamed to clients carried the raw provider error, including the provider URL, the stack and the full request body: system prompt, conversation and tool definitions. Every error the server streams now uses the same form a failed run saves in thread history: name, message, Mastra error `id`/`domain`/`category`, a tool error's own `code`, `isRetryable`, and the provider's status code, response body, request ID, model ID, error codes and reason. This covers `error` and `tool-error` chunks, a sub-agent's errors nested in `tool-output`, workflow and background-task chunks, failed tool calls in `finish` steps, a failed workflow's `workflow-finish`, and a sub-agent tool failure on the agent controller stream. String errors are sent unchanged.

If your client read `url`, `requestBodyValues`, `responseHeaders`, `stack`, `cause` or `details` from a streamed error, read `statusCode`, `responseBody`, `requestId`, `modelId` and `codes` instead. The raw error is still available on the server, for example in the agent's `onError` callback.

The server builds this form with the installed `@mastra/core`. With a core older than this release, the error keeps the provider fields but not the Mastra error `id`/`domain`/`category`, the own `code` or `isRetryable`. Upgrade `@mastra/core` together with `@mastra/server` to keep them.

```ts
// Before
const { url, requestBodyValues } = chunk.payload.error;

// After
const { statusCode, responseBody, requestId, modelId, codes } = chunk.payload.error;
```
