---
'@mastra/core': patch
---

Agents no longer rebuild each tool's model-facing input JSON Schema on every run. Previously an unchanged Standard Schema (for example Zod) tool input was converted again for every turn, so CPU cost grew with the number of tools. The converted schema and its input validation schema are now reused per schema and model compatibility settings, and each run still receives its own copy of the JSON Schema, so changing one run's schema cannot affect another.
