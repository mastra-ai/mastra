---
'@mastra/server': patch
---

Fixed failed model calls sending the whole model request to clients. When a model call failed, the error streamed to clients carried the raw provider error, including the provider URL, the stack and the full request body: system prompt, conversation and tool definitions. Every error the server streams now uses the same form a failed run saves in thread history: name, message, Mastra error `id`/`domain`/`category`, a tool error's own `code`, `isRetryable`, and the provider's status code, response body, request ID, model ID, error codes and reason. This covers `error` and `tool-error` chunks, a sub-agent's errors nested in `tool-output`, workflow and background-task chunks, failed tool calls in `finish` steps, a failed workflow's `workflow-finish`, and a sub-agent tool failure on the agent controller stream. String errors are sent unchanged.

Requires `@mastra/core` 1.87.0 or later.
