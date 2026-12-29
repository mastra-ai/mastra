---
'@mastra/slack': patch
---

Fixed listing and disconnecting Slack installations after the encryption key changes. Both failed when an installation's saved secrets could not be decrypted, which also blocked reconnecting the agent.
