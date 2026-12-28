---
'@mastra/memory': patch
---

Fixed Observational Memory's `auto` model selection for custom providers named `constructor`, `toString` or other inherited object properties. When Google is unavailable and no mapping exists, it now reuses the main model.
