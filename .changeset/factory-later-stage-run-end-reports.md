---
'@mastra/factory': patch
---

Fixed sessions following a Factory card not being told when a later stage ended. Once one stage had reported that it was done, the stages after it ended without a notice. Also fixed a "finished" notice sent when a person moved a card into a stage, before that stage had started.
