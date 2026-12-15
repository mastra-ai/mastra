---
'@mastra/code-sdk': patch
---

Added `formatHeadlessUsageSections()` to `@mastra/code-sdk/headless/index`. It returns the headless options, thread behavior, settings, exit codes and examples of the usage text as a string, so a CLI can show them inside its own help. `printHeadlessUsage()` prints the same text as before.
