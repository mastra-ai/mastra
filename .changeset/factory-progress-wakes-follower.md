---
'@mastra/factory': patch
---

Fixed a session going silent while its side session kept working. Progress reports never woke an idle follower, so a Slack thread waiting on a side session posted nothing until someone nudged it, even after the side session had reported "Draft PR is open". Now:

- A side session's progress report sent while its origin waits on an answer (the origin messaged it and hasn't heard back since) wakes the origin. It is sent as high-priority progress, so the message can still be answered with `inReplyTo` and the report stays outside the signal rate cap.
- A progress report wakes a person's session (not a side session, not a work-item run) when no session has woken it for 15 minutes, so these check-ins wake it at most four times an hour. Progress that answers a waiting origin (above) isn't held to that interval. Updates in between still replace each other quietly.
