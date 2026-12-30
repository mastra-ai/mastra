---
'@mastra/playground-ui': patch
---

Fixed managed agent sessions dropping the thinking level for models routed through the Mastra gateway. The session now sends the level itself and the server asks each model in its own form, so a fallback model is no longer sent options meant for the first one.
