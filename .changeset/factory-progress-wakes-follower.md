---
'@mastra/factory': patch
---

Fixed a session going silent while its side session kept working. Progress reports never woke an idle follower, so a Slack thread waiting on a side session posted nothing until someone nudged it, even after the side session had reported "Draft PR is open". A progress report now wakes the follower when no session has woken it for 15 minutes, so a follower is woken by progress at most four times an hour; updates in between still replace each other quietly.
