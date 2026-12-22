---
'@mastra/playground-ui': patch
---

Fixed the Knowledge graph shifting when a level of pages, or of scopes that collapse into one group circle, loads. A page whose children haven't loaded now shows one stand-in dot for all of them instead of up to eight, and its room in the layout comes from its child count, so it is the same before and after they load. A group circle appears where the stand-in dot was. Several scopes of different types can still nudge nearby pages when they load, but by less than before.
