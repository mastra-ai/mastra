---
'@mastra/playground-ui': patch
---

Fixed the model picker recommending outdated models when release dates are missing. It now compares the version in the model's name, so a new model is recommended even before its release date is known.
