---
'@mastra/factory': patch
---

Pull requests a Factory card's run opens on Platform now link back to that card. Platform's GitHub pull request lookup returned only the base repository and head branch, so the check that the pull request matches the one the run created always failed and the link was never saved. It now returns the pull request's number and URL too.
