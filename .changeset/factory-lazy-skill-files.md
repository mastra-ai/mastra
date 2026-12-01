---
'@mastra/factory': patch
---

Skills passed to `MastraFactory({ skills })` now load files from `createSkill()` file loaders only when the agent reads them, instead of when the Factory discovers its skills.
