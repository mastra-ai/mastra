---
'@mastra/platform-workspace': patch
---

Repository templates no longer add separate build steps to mark each repository and the workspace setup as done. The repository's last step writes the marker, so build logs are shorter.
