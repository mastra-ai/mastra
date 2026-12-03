---
'@mastra/playground-ui': patch
---

Fixed Managed agent chats showing a failed run twice when its thread opens or reconnects. The chat shows the failure the server saved, and shows why the run failed as text only while history doesn't hold it yet.
