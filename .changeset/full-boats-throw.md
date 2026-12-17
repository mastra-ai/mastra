---
'@mastra/ai-sdk': patch
---

Fixed named data chunk types from `handleChatStream` and `handleNetworkStream` with `version: 'v7'`. When your app's `ai` version matched the one bundled with `@mastra/ai-sdk`, data chunks like `data-weather` were typed as a generic `data-${string}` and lost their payload type. They now keep the data types declared on your `UIMessage`.
