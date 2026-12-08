---
'@mastra/core': patch
---

A Knowledge timeline item link written with extra slashes in its page path, such as `[[org:acme#/archive//incidents@<item id>]]`, now links once a timeline moves to that path. Before, it stayed unresolved until `knowledge.reindexLinks()` ran.
