---
'@mastra/platform-workspace': patch
---

Repository templates no longer add a separate build step to mark each repository as set up. The repository's last step writes the marker, so build logs are shorter.
