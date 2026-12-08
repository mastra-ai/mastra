---
'@mastra/factory': patch
---

Fixed sessions following a Factory card not being told when a later stage ended, such as Review after Building had reported that it was done. A stage now gets its own "finished" notice when it runs under a different role than the stage before it. Also fixed a "finished" notice sent when a person moved a card into a stage, before that stage had started.
