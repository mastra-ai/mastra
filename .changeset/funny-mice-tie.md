---
'@mastra/client-js': patch
'@mastra/react': patch
---

Fixed `useChat` waiting forever on a thread stream left on a lost network, for example after a phone switched networks: a stream that sends nothing for a minute, heartbeats included, is reopened. A reopen waiting out its backoff now goes at once when the browser is back online or the page comes back to the foreground.
