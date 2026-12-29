---
'@mastra/valkey-streams': patch
---

Fixed a connection that stayed open when subscribing failed just as the last other subscriber of the same topic left.
