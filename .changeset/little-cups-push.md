---
'@mastra/factory': patch
---

Fixed Factory sessions forgetting session state after a server restart or an idle unload. The agent still knows the pull request it opened. A setup command that already failed is not run again on every start. The agent is now told when its sandbox runs on a new VM, so it can check for lost work. A setup command that runs past the 15 minute limit now counts as failed instead of delaying every later start.
