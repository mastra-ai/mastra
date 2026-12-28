---
'@mastra/playground-ui': patch
---

Fixed managed agent sessions dropping the thinking level for models routed through the Mastra gateway. A message sent with a thinking level now waits for the session's own model catalog, so a model the catalog says can reason gets the level, and one that cannot is never asked. If the catalog can't be read, the session shows an error instead of sending without the level.
