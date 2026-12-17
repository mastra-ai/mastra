---
'@mastra/factory': minor
---

Added **Rebase merge request** to the workspace panel for GitLab sessions. When GitLab requires a rebase, the session owner or an organization admin can ask GitLab to rebase the branch and move the session checkout onto the new commits. The next push can then fast-forward.

If Factory restarts, stops polling or encounters a local file conflict, choose **Resume checkout sync** to finish the existing attempt without submitting another rebase. Factory preserves unpushed commits, uncommitted changes, and untracked or ignored files.

Factory requires an idle agent to start a rebase and holds new work while it follows GitLab. The action is available in single-process deployments.
