---
'@mastra/factory': patch
---

Fixed Factory sessions on the evented engine never hearing about reviews on the pull requests they opened. The session was not subscribed to its pull request or merge request, and audit events for `git commit`, `git push` and `gh pr create` were dropped, because the step that ran the tool had lost the session's organization and project. Both are now restored from the stored session row.

Agent audit events are filed under the project of the stored session row, even when session state names a different one. An event for a session whose row has no project is not recorded.

A session now has at most one subscription per pull request or merge request. Duplicate subscriptions written by earlier versions are removed at startup. The open one is kept, then one Factory created for a pull request the session opened, then the newest. When a removed duplicate was created by Factory and the kept one was not, the kept one takes its source, so reviewer comments keep waking the session. Duplicates that belong to different organizations are left in place: the unique index is then not created and a warning names them.
