---
'@mastra/core': patch
---

Fixed agent replies being saved as two messages (reasoning in one, text in the other) when output processors run on a serialized `MessageList`, such as a remote memory service. `serialize()` now keeps the record of split response messages, so `cloneForPersistence()` merges them back into one message before saving.
