---
'@mastra/ai-sdk': patch
---

Allow `handleChatStream` and `handleNetworkStream` to accept messages from newer AI SDK v7 releases, including `ai@7.1.1`, without losing compatibility with older v7 response helpers or erasing custom metadata and data chunk types.
