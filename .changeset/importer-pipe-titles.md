---
'@mastra/core': patch
'@mastra/playground-ui': patch
---

Knowledge importers, the `knowledge_page` tool and `knowledge.upsertPage()` now accept page names that contain `|`, such as `Q3 | Q4 plan`, on create and rename, instead of refusing them. Keys that contain `|` are still refused when a page, folder or anchor is created, so labeled links stay unambiguous; a path create whose title would become such a key needs an explicit `key`. Links the importer writes to a page whose saved key already contains `|` now escape it as `\|`, so the link reaches that page instead of reading the rest as a label.

A Knowledge link `[[a|b]]` now always opens page `a` with the label `b`, in agent tools and in Studio. Before, a page whose key or name was `a|b` took the link. Link to such a page by escaping each `|`, as in `[[Q3 \| Q4 plan]]`. Importing a page titled `Rota|On call` no longer moves existing `[[Rota|On call]]` links off `Rota`.
