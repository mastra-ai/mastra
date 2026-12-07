---
'@mastra/core': patch
---

Fixed `subscribeToThread({ withRunStatus: true })` missing the final run status after another process force-recovered a durable run. Subscribers got the recovered run's text and `finish` chunk but never its `success` status, so a UI waiting for that status stayed on "running". Fixes [#32529](https://github.com/mastra-ai/mastra/issues/32529).
