---
'@mastra/core': patch
---

Fixed a chat that stopped replying after approving a tool call on a server that cannot resume the waiting run (for example, after switching a deployment from the evented engine back to the default engine). The approval now ends with an error instead of showing the same prompt again, and the next message gets a reply. The tool does not run.
