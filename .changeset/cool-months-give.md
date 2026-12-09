---
'@mastra/core': patch
---

Fixed notification inbox reads after a summary replaying unrelated unread notifications. Summary-only low and medium notifications now leave the unread queue after their summary is persisted, while their full details remain readable.
