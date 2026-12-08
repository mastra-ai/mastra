---
'@mastra/memory': patch
---

Fixed `memory.recall()` ignoring the `include` option. Messages named in `include`, with the context requested around them, now come back next to the page, also when history is limited by tokens. On a branch thread this includes messages the branch inherits. An included message from any other thread, or context from another thread, is left out, whatever the semantic recall scope. `include` is still not read when history is turned off (`lastMessages: false`) and no `perPage` is passed.
