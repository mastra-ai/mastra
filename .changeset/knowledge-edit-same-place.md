---
'@mastra/core': patch
---

Fixed `knowledge_page` refusing an edit that repeats the page's current `parent` or `key`. A matching value is now accepted, as a matching `scope` already was. A different value is still refused and nothing is written.
