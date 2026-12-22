---
'@mastra/playground-ui': patch
---

Fixed the Knowledge graph shifting while a level loads. A page whose children haven't loaded now shows one stand-in dot for all of them instead of up to eight, and keeps the same room in the layout before and after they load. When the children turn out to be scopes that collapse into one group circle, the group appears where the stand-in dot was, and the rest of the graph stays still.
