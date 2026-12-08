---
'@mastra/psychoscript': patch
---

Code Mode now tells the model to call tools as `tools.name(input)`, and to use `tools["name"](input)` only for a name that isn't a valid JavaScript identifier. Programs read more naturally and no longer quote every tool name.
