---
'@mastra/core': patch
---

Fixed thread subscribers receiving the whole model request when a run failed. The `error` and `tool-error` parts broadcast to thread subscribers, including a sub-agent's errors nested in `tool-output` and the failure replayed to clients that reopen the thread, now carry the error in the form history saves instead of the raw provider error with its URL, stack, system prompt, conversation and tool definitions. That form, returned by `toPersistedErrorIdentity` from `@mastra/core/error` and saved on failed runs' error parts, now also keeps a Mastra error's `id`, `domain` and `category`, an error's own `code`, and `isRetryable`.
