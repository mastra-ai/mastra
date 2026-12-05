---
'mastra': patch
---

A 401 from the platform now says `MASTRA_API_TOKEN was rejected` when `MASTRA_API_TOKEN` is set, instead of telling headless callers their session expired and to run `mastra auth login`. `mastra auth whoami` now verifies `MASTRA_API_TOKEN` before reporting it as authenticated.
