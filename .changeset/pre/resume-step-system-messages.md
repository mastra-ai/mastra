---
'@mastra/core': patch
---

Fixed system messages added in `processInputStep` leaking into every step after a suspended agent run is resumed. The resumed run now starts from the same system messages the suspended run did, so each step gets only the messages its own processors add.
