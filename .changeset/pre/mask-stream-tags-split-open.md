---
'@mastra/core': patch
---

Fixed `maskStreamTags` leaking the masked text when an opening tag was split across chunks and the chunk completing it also carried content, for example `['Hello <sec', 'ret>hidden</secret> world']`. A partial opening tag at the very end of a stream is now kept instead of dropped.
