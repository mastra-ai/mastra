---
'@mastra/playground-ui': patch
---

Fixed managed agent sessions dropping the thinking level for models routed through the Mastra gateway. The session now passes the model's catalog entry when it sends, so a model the catalog says can reason gets the level, and one that cannot is never asked.
