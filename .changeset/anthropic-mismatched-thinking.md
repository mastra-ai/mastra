---
'@mastra/core': patch
---

Fixed runs on newer Claude models failing with a 400 (`The block is bound to a different conversation`) when the tools or system prompt changed mid-conversation, such as when approving a plan switches to a mode with other tools. `ProviderHistoryCompat` now drops the rejected thinking blocks and retries.
