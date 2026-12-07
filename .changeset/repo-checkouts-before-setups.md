---
'@mastra/e2b': patch
'@mastra/platform-workspace': patch
---

Repository templates now clone and check out every repository before running any setup command. Editing one repository's setup command no longer clones the repositories after it again, and setup commands can use the other repositories. Templates rebuild once after upgrading.
