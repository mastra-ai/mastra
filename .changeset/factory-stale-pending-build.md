---
'@mastra/factory': patch
---

A sandbox template build that the provider still reports as pending or building after the 30-minute build wait no longer blocks later rebuilds. The next scheduled, push or manual trigger treats it as failed and starts a new build.
