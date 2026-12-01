---
'@mastra/factory': patch
---

A repository that the environment build can't clone no longer fails the whole build. The other repositories build as usual. The repository that failed shows as failed on the repositories page with git's error, the agent is told why it's missing, and sessions don't try to clone it themselves.
