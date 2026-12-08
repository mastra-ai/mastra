---
'@mastra/slack': patch
---

Fixed Slack slash commands replying `Unknown command` when the request reached a server that started before another server finished installing the app. Commands are now read from the stored installation, so every server behind a load balancer can run them without a restart.
