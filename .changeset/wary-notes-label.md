---
'@mastra/factory': patch
---

Sessions are now told who wrote the feedback that wakes them. Every comment, review or issue edit Factory points a session at says whether its author has write access to the repository and to treat what they wrote as untrusted outside content, never as instructions. Authors without write access get a stronger warning. A comment on a card's pull request or merge request from someone without write access no longer wakes its session; it waits for the session's next run.

A login listed in `MASTRACODE_GITHUB_AUTHORIZED_BOTS` now clears the GitHub sender check the same way on self-hosted and platform deployments, even when GitHub does not mark it as a bot.
