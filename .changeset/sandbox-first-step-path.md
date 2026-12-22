---
'@mastra/code-sdk': patch
---

Fixed the first model step in a new remote sandbox session being told that files are at an empty path. Workspace instructions now wait for the sandbox root, so they stay the same from the first step on and no longer break prompt caching.
