---
'@mastra/schema-compat': patch
'@mastra/core': patch
---

Fixed nullable tool fields being sent to Gemini with the unsupported `nullable` keyword when using AI SDK 7 Google models. They are now sent as standard JSON Schema null types. This also covers the fields that `autoResumeSuspendedTools` adds to every tool. Older AI SDK versions are unchanged.
