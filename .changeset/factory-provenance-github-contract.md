---
'@mastra/factory': patch
---

`createFactoryPhaseStateProcessor` now takes any GitHub access that can read back a pull request (`getInstallationOctokit`), not only the full GitHub integration class, so Platform's GitHub adapter can link pull requests to the cards that opened them.
