---
'@mastra/factory': patch
---

Fixed Factory card runs and side sessions starting on a built-in model nobody chose. When no default model is set and no usable provider is connected, the run now stops before it starts and says what to change in **Settings → Models**. Before, it tried the built-in model, retried, and failed with a missing credential error for a provider you may never have set up.

This also covers cards the Factory started before model routing was switched to personal models: they now say to switch the routing instead of naming an unfamiliar model.
