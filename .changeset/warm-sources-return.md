---
'@mastra/core': patch
---

Fixed Knowledge importers treating their own pages as someone else's when a source was left out and then included again. The importer now takes back pages it created that nobody else has edited, so earlier text no longer returns when the source deletes the item.

Also fixed runs that failed every time an importer took over a page whose text was too long to keep in a note. Only that item is refused now, with reason `occupied`, and the rest of the run is saved.
