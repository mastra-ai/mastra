---
'@mastra/factory': patch
---

Fixed chat threads (such as Slack) not getting a link to pull requests a card opened. The thread's agent was told every pull request link is posted for it, but that only happens for pull requests it opens itself, so it left out links to pull requests a card or side session opened. It now links those, and the build and self-review steps send the pull request's full URL to whoever follows the card when they finish.
