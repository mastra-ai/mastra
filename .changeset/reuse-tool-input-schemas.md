---
'@mastra/core': patch
---

Agents no longer rebuild each tool's JSON Schemas on every run. Previously an unchanged tool's input schema (Standard Schema such as Zod, or plain JSON Schema) and Standard Schema output schema were converted again for every turn, so CPU cost grew with the number of tools. The converted input schema, its input validation schema and the output schema are now reused per schema and model compatibility settings, and each run still receives its own copy of the JSON Schema, so changing one run's schema cannot affect another.
