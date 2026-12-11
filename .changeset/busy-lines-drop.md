---
'@mastra/core': patch
---

Fixed a chat that got stuck after approving a tool call on a server that cannot resume the waiting run, such as after switching a deployment between an evented durable agent and a plain (non-durable) agent. The approval now ends with an error instead of showing the same prompt again, and the chat keeps working. The tool does not run. After a switch away from the evented engine, a message sent before the previous server's thread lease expires (about 15 seconds by default) may need to be sent again.
