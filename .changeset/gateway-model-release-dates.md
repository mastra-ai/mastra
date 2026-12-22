---
'@mastra/core': patch
---

Fixed missing release dates and deprecation marks on models listed through the Mastra gateway and Netlify. Without them, model pickers couldn't tell which models were new and recommended outdated ones.

`listAvailableModels()` now also marks deprecated models from any provider with `deprecated: true`.

This includes models the Mastra gateway lists under their maker's name, such as Alibaba's.
