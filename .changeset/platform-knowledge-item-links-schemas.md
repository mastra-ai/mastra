---
'@mastra/platform': patch
---

PlatformKnowledge now reads item links and the instance's property schemas from the hosted Knowledge service. Pages show the sequence items that link to them, and agents resolve property schemas from the instance config, not only the ones importers saved. Against a service that doesn't have these operations yet, item links read as none and schemas come from importers, as before.
