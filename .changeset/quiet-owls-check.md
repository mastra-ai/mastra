---
'@mastra/platform': patch
---

`project.getKnowledge()` now refuses a Knowledge instance that belongs to another project before reading any of its pages, even when the access token can reach both projects. Knowledge requests also go through the project's configured `fetch` and no longer follow redirects, so the access token is never sent to another host.
