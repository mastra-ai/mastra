---
'@mastra/core': patch
---

Fixed `subscribeToThread({ withRunStatus: true })` missing the final run status when a durable run continued in a different process, either because that process resumed the run or because it force-recovered it. Subscribers got the run's text and `finish` chunk but never its `success` status, so a UI waiting for that status stayed on "running". Fixes [#32529](https://github.com/mastra-ai/mastra/issues/32529).
