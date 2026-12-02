---
'@mastra/core': patch
'@mastra/libsql': patch
'@mastra/pg': patch
'@mastra/mysql': patch
'@mastra/mongodb': patch
---

Fixed Knowledge search missing pages that match a rare query word. A search like "issues related to LibSQL" used to rank pages by how many query words they matched, so pages full of common words ("issues", "related", "to") filled the results and the pages about LibSQL fell out. Each matched word now counts by how rare it is across the pages and notes you can read, so the LibSQL pages rank first.

Notes now rank in the same list as pages instead of after them. A note that matches a rare word can take a result slot ahead of weaker page hits, and it still comes with its parent page.
