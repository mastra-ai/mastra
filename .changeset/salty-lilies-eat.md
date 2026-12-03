---
'@mastra/core': patch
---

Fixed thread subscribers receiving the whole model request when a run failed. The `error` and `tool-error` parts broadcast to thread subscribers, including a sub-agent's errors nested in `tool-output`, a processor rejection's error in its tripwire metadata, and the failure replayed to clients that reopen the thread, now carry the error in the form history saves instead of the raw provider error with its URL, stack, system prompt, conversation and tool definitions. That form, returned by `toPersistedErrorIdentity` from `@mastra/core/error` and saved on failed runs' error parts, now also keeps a Mastra error's `id`, `domain` and `category`, an error's own `code`, and `isRetryable`.

A sub-agent's, nested workflow's or workflow agent step's errors now reach the supervisor's own stream in this form too, a durable sub-agent's and a sub-agent on a v1 model included. A live error a tool forwards itself, for example from its own `agent.stream()` call, gets the same form. A tool's own plain values are forwarded, broadcast and replayed as written, whatever their shape.

If your thread subscriber read `url`, `requestBodyValues`, `responseHeaders`, `stack`, `cause` or `details` from a broadcast error, or from a sub-agent's error in `tool-output` on the agent's own stream, read `statusCode`, `responseBody`, `requestId`, `modelId` and `codes` instead. The raw error is still available on the server, for example in the agent's `onError` callback or the stream result's `error`.

```ts
// Before
const { url, requestBodyValues } = part.error;

// After
const { statusCode, responseBody, requestId, modelId, codes } = part.error;
```
