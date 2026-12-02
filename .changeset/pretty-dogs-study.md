---
'@mastra/core': patch
---

Cached the Mastra Gateway model list so model pickers open fast. The list is about 3 MB and was downloaded again on every call. It is now shared by every Gateway instance using the same URL and API key, refreshed in the background every 5 minutes, and the last list that loaded is kept if a refresh fails. Apps that create a new Gateway per request, one per agent key, now get the cache too.
