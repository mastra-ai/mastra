---
'@mastra/factory': patch
---

Fixed a session going silent while its side session kept working. Progress reports never woke an idle follower, so a Slack thread waiting on a side session posted nothing until someone nudged it, even after the side session had reported "Draft PR is open". Now:

- A side session's progress report sent while its origin waits on an answer (the origin messaged it and hasn't heard back since) is delivered as the reply to that message, so it wakes the origin.
- A progress report wakes a person's session (not a side session, not a work-item run) when no session has woken it for 15 minutes, so it is woken by progress at most four times an hour. Updates in between still replace each other quietly.
