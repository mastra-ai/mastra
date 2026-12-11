---
'@mastra/factory': minor
---

Added a **Rebase merge request** button to the workspace panel of GitLab sessions. When GitLab says a merge request a session opened must be rebased, the session's owner or an organization admin can rebase it from Factory: GitLab rebases the branch, then the session's checkout moves onto the rebased branch, so the agent's next push is no longer rejected.

The rebase stops before anything changes when the session has uncommitted changes or commits it never pushed, and while the agent is working; a run that starts during the rebase, or a tool call approved during it, waits for the rebased checkout. Untracked and ignored local files are never overwritten. A conflict, or a source branch protected from force push, is reported with GitLab's reason. When GitLab takes longer than two minutes, the session keeps waiting and follows the rebase when GitLab finishes. Nothing is force-pushed from the sandbox.

Backed by two new routes, `GET /web/user-sessions/:sessionId/change-request` and `POST /web/user-sessions/:sessionId/change-request/rebase`, and an optional `rebasePullRequest` method on the `VersionControl` contract, implemented for GitLab.

The button is not offered in a deployment that runs several Factory processes over a shared `pubsub`, because the hold that keeps the agent off the checkout during a rebase covers one process.
