---
'@mastra/core': patch
---

Fixed Knowledge page delete silently destroying notes the deleting agent can't see. The `knowledge_page` tool now refuses to delete a page that holds notes stamped with scopes the run can't read (for example, notes private to another thread), and suggests merging the page into another page instead so those notes are kept.
