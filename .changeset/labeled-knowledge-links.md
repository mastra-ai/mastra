---
'@mastra/core': patch
'@mastra/playground-ui': patch
---

Support `[[ref|label]]` Knowledge links: resolve and index the ref while displaying the label. Preserve labels when correcting page references.

A link whose whole text names an existing page still goes to that page, so links to pages saved with `|` in their key or name keep working. Write `\|` for a literal `|` in a ref; corrected refs escape it. New page keys and names, and importer keys, can no longer contain `|`.
