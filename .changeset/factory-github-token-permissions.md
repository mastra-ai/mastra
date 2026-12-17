---
'@mastra/factory': patch
---

Fixed Factory sessions on Mastra Platform failing to start a sandbox with "Project tokens and organization API keys may request at most…". Factory no longer requests the `workflows` permission for repository tokens, which Mastra Platform doesn't grant to project tokens. Until Platform allows it, sessions can't push changes to files under `.github/workflows/`.
