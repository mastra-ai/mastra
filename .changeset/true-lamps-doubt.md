---
'@mastra/server': patch
---

Fixed failed model calls sending the whole model request to clients. When a model call failed, the `error` chunk streamed from agent routes carried the raw provider error, including the provider URL and the full request body: system prompt, conversation and tool definitions. Error chunks now carry only the error's name and message plus provider details (status code, response body, request ID, model ID, error codes and reason), the same fields saved on the failed run's error part in thread history. String errors are sent unchanged. Set `streamOptions.redact: false` on your server adapter to keep sending the raw error.
