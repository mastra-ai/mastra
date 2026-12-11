---
'@mastra/server': patch
---

Knowledge routes now answer `403` when a run would reach two scopes of one exclusive group, and the Knowledge graph route returns a scope's `none` rules as `denials` next to its grants.
