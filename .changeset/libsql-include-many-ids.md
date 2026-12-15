---
'@mastra/libsql': patch
---

Fixed listing messages with more than 500 included message IDs in LibSQL. Requests that included 501 or more IDs, such as recovering many saved messages or recalling many related messages, failed with a "too many terms in compound SELECT" error. They now return all requested messages in chronological order. Fixes [#32480](https://github.com/mastra-ai/mastra/issues/32480).
