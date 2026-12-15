---
'@mastra/core': patch
'@mastra/playground-ui': patch
---

A Knowledge link `[[a|b]]` now always opens page `a` with the label `b`, in agent tools and in Studio. Before, a page whose key or name was `a|b` took the link. Link to such a page by escaping each `|`, as in `[[Q3 \| Q4 plan]]`. Importing a page titled `Rota|On call` no longer moves existing `[[Rota|On call]]` links off `Rota`. Links saved before this change keep their old target in backlinks until their page is written again; run `knowledge.reindexLinks()` once after upgrading to update them all.
