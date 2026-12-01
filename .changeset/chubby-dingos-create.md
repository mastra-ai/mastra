---
'@mastra/server': patch
---

Keep custom-route abort signals alive after production bundling so client disconnects still stop streamed agent runs. Fixes #31937.
