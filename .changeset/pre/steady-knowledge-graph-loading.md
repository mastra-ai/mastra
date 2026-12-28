---
'@mastra/playground-ui': patch
---

Fixed the Knowledge graph shifting when a level of pages or scopes loads. A page whose children haven't loaded now shows one stand-in dot for all of them instead of up to eight, and its room in the layout comes from its child count, so the pages around it stay where they are. A group circle appears where the stand-in dot was. Scopes of different types under one page now sit in rows, clear of each other.
