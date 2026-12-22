---
"@mastra/temporal": minor
---

Added spans for `.parallel()`, `.branch()`, `.foreach()`, loops, and sleeps to the trace of a Temporal workflow run. Their steps and condition checks are now recorded under them, as the default workflow engine does. Each of these spans adds two activities to the run.
