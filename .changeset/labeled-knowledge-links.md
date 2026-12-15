---
'@mastra/core': patch
'@mastra/playground-ui': patch
---

Support `[[ref|label]]` Knowledge links: resolve and index the ref while displaying the label. Preserve labels when correcting page references.

A link whose whole text names an existing page still goes to that page, so links to pages saved with `|` in their key or name keep working. Write `\|` for a literal `|` in a ref; corrected refs escape it. New page keys and names can no longer contain `|`, including imported pages keyed by their source ID or path; a page that already has `|` in its name can still be edited without renaming it. Studio chat, tool cards and page views follow the same rule.
