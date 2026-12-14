---
'@mastra/core': patch
---

Fixed slow agent runs with long message histories when a processor returns a message array. Matching the returned messages against the previous history now takes time proportional to the history length instead of its square, so processors no longer add noticeable delay on threads with thousands of messages. Message removal and ordering are unchanged. Fixes [#32265](https://github.com/mastra-ai/mastra/issues/32265).
