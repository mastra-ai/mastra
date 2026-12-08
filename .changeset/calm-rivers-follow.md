---
'@mastra/factory': patch
---

Fixed Factory sessions on the evented engine never hearing about reviews on the pull requests they opened. The session was not subscribed to its pull request or merge request, and audit events for `git commit`, `git push` and `gh pr create` were dropped, because the step that ran the tool had lost the session's organization and project. Both are now restored from the stored session row.

Agent audit events are filed under the project of the stored session row, even when session state names a different one. An event for a session whose row has no project is not recorded.

A session now has at most one subscription per pull request or merge request, enforced by a unique index on `integration_subscriptions`. A database that already holds duplicate subscriptions from an earlier version keeps them: the index is then not created, Factory logs a warning at startup, and the index is added once the duplicates are removed.
