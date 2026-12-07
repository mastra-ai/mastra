---
'@mastra/factory': patch
---

Fixed Factory sessions losing track of their sandbox after a server restart or an idle unload. The agent still knows the pull request it opened and is told when its sandbox was replaced. A setup command that already failed or timed out is no longer run again on every start.
