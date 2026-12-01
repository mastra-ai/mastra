---
'@mastra/core': patch
'@mastra/code-sdk': patch
---

Send the `x-opencode-session` header automatically for `opencode-go` models, so OpenCode Go inference no longer fails with a 400 `MissingSessionID`. A session header you set explicitly is preserved (matched case-insensitively), otherwise the call-time `x-thread-id` supplies the session for both generation and streaming, otherwise the model-resolution `x-thread-id` is reused, and otherwise a UUID is generated once per resolved model and reused from that model's cache entry.

Fixes #31918.
