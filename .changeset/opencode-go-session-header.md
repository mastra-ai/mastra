---
'@mastra/core': patch
---

Send the `x-opencode-session` header automatically for `opencode-go` models, so OpenCode Go inference no longer fails with a 400 `MissingSessionID`. A non-empty session header you set is used as-is (matched case-insensitively, and empty values are ignored), otherwise the call-time `x-thread-id` supplies the session for both generation and streaming, otherwise the model-resolution `x-thread-id` is reused, and otherwise a UUID is generated once per resolved model and reused from that model's cache entry.

Fixes #31918.
