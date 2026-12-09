---
'@mastra/server': patch
'@mastra/code-sdk': patch
'mastracode': patch
'@mastra/core': patch
---

Added `/permissions revoke <category>` to undo an "always allow" choice on the current thread. "Always allow" choices now survive restarts and are shown as belonging to the thread instead of the session.
