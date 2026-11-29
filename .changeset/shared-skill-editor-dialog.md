---
'@mastra/playground-ui': patch
---

The stored-skill dialog now uses Factory's skill editor: inline name and description, markdown instructions, and a save bar once something changes. `NewSkillEditor`, `SkillEditor` and `SkillSaveBar` are shared so other hosts can draw the same editor over their own APIs.
