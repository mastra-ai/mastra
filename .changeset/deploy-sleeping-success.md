---
'mastra': patch
---

Fixed `mastra deploy` and `mastra env restart` waiting until they timed out when the deploy had already scaled to zero (`sleeping`). A sleeping deploy is now reported as a success, and `mastra deploy` prints the Studio and server URLs right away. Fixes [#32509](https://github.com/mastra-ai/mastra/issues/32509).
