---
'@mastra/observability': patch
'@mastra/core': patch
---

Fixed cost estimates for OpenAI calls that run in the `flex` or `fast` (formerly `priority`) service tier. These calls were recorded at the standard price, but OpenAI charges about half for `flex` and more for `fast`. When every call in a generation runs in the same tier, the generation now gets that tier's price from models.dev, cache reads included. Cost metadata shows the tier as `serviceTier`.
