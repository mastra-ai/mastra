---
'@mastra/core': patch
'@mastra/code-sdk': patch
---

Send the `x-opencode-session` header automatically for `opencode-go` models, so OpenCode Go inference no longer fails with a 400 `MissingSessionID`. An explicit session header is preserved (matched case-insensitively), otherwise the model-resolution `x-thread-id` is reused, otherwise a UUID is generated once per resolved model and reused for cached model configs.

Fixes #31918.
