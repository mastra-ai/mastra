---
'@mastra/playground-ui': patch
'@mastra/client-js': patch
---

Factory's session panel Workspace section (repository, branch, pull request edge and changes card) now lives in playground-ui so other hosts can draw it. `@mastra/client-js` exports the `WorkspaceChange`, `PullRequestSubscription` and `LinkedRepositoryPayload` types it uses.
