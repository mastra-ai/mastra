---
'@mastra/pg': patch
---

Fixed slow oldest-first reads of Knowledge activity on PostgreSQL. `listPageActivity` with `order: 'asc'` could read every page in a scope, and every note, to return a few events. In a Knowledge with tens of thousands of pages one call could take seconds or minutes. It now reads the feed in order and stops at the limit. The events returned and who can see them are unchanged, and there is no migration.
