---
'@mastra/playground-ui': patch
'@mastra/factory': patch
'mastra': patch
---

Fixed the model pickers recommending outdated models. When a release date is missing, they now compare the version in the model's name, so a new model is recommended even before its release date is known. Models listed under Alibaba now count as Qwen.

The Factory model pickers also no longer offer deprecated models, such as Claude Opus 4.1. A deprecated model you already selected stays in the list and keeps working.
