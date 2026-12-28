---
'@mastra/react': patch
---

Fixed `useChat` showing a failed reply below a message the user sent while that reply was still running. The failure now appears directly after the reply it belongs to, matching the order after a reload.
