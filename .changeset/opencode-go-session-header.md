---
'@mastra/core': patch
'@mastra/code-sdk': patch
---

Send the `x-opencode-session` header automatically for `opencode-go` models, so OpenCode Go inference no longer fails with a 400 `MissingSessionID`. A non-empty session header you set is used as-is (matched case-insensitively, and empty values are ignored), otherwise the call-time `x-thread-id` supplies the session for both generation and streaming, otherwise the model-resolution `x-thread-id` is reused, and otherwise a UUID is generated once per resolved model and reused from that model's cache entry. The `@mastra/code-sdk` release also raises its `@mastra/core` peer dependency floor to `>=1.87.0-alpha.18`, the first Core release that sends this header, so upgrading `@mastra/code-sdk` may need `@mastra/core` at `>=1.87.0-alpha.18` in the same step.

Fixes #31918.
