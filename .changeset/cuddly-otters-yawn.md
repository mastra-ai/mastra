---
'@mastra/core': patch
---

Fixed evented workflows continuing to the next step after a step called `bail()`. If the same step event was delivered twice and the second copy arrived just after the bail was saved, it could run the steps after the bail. The run now ends with the bail result.
