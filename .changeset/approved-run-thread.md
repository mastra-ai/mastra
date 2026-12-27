---
'@mastra/core': patch
---

Plain agents keep resumed streams on the original thread when a tool is approved or declined from another thread. Outside streams wait for the resumed run to finish or suspend again.

A child started by a plain agent’s tool can now run during its parent’s turn, even when the tool does not await it. Previously the child waited for the parent to finish. Its input can now appear before the parent’s reply.

- Before: parent input → parent reply → child input → child reply.
- Now, for example: parent input → child input → parent reply → child reply.
