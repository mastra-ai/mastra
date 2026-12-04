---
'@mastra/code-sdk': patch
---

`@mastra/code-sdk` now requires `@mastra/core >=1.87.1 <2.0.0-0`. A Factory session that fell back can start its next turns on the fallback model, which reorders the model list. Core `1.87.0` and older resume a suspended run by position, so after that reorder they could continue on the wrong model. Upgrade `@mastra/core` together with `@mastra/code-sdk`.
