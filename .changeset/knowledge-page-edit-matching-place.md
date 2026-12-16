---
'@mastra/core': patch
---

Fixed `knowledge_page` edits failing when an agent also passes the page's own `scope`, `parent` or `key`. An edit now accepts these when they name where the page already is, and changes only what the edit writes. Any other value is still refused with the "use op \"move\"" error, and a refused edit writes nothing.
