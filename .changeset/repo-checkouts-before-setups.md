---
'@mastra/e2b': patch
'@mastra/platform-workspace': patch
---

Repository templates now clone every repository, then check out each pinned commit, then run the setup commands. A push no longer clones the repositories after the changed one again, editing a setup command no longer checks anything out again, and setup commands can use the other repositories. Templates rebuild once after upgrading.
