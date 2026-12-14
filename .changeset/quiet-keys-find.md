---
'@mastra/cloudflare': patch
---

Fixed message lookup by ID in Cloudflare KV storage returning nothing for threads whose ID contains a colon. The lookup now keeps the whole thread ID, so `listMessagesById` and the recall tool find messages in those threads.
