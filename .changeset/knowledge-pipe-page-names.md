---
'@mastra/core': patch
---

Knowledge importers, the `knowledge_page` tool and `knowledge.upsertPage()` now accept page names that contain `|`, such as `Q3 | Q4 plan`, on create and rename, instead of refusing them. Keys that contain `|` are still refused when a page, folder or anchor is created, so labeled links stay unambiguous; a path create whose title would become such a key needs an explicit `key`. Links the importer writes to a page whose saved key already contains `|` now escape it as `\|`, so the link reaches that page instead of reading the rest as a label.

```ts
await knowledge.upsertPage({ scope: 'org:acme', path: 'q3-q4-plan', name: 'Q3 | Q4 plan', body: 'Goals.' });
// Link it with [[org:acme#q3-q4-plan]] or [[Q3 \| Q4 plan]].
```
