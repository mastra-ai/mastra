---
'@mastra/factory': minor
---

Agents can now push and open change requests from branches other than the session branch, and self-hosted GitHub sessions with several repositories get one token that covers all of them.

**Push or open a change request from another branch**

`source_control_push_branch` takes an optional `branch`. The branch is created at the current HEAD (or moved up to it) and pushed. Pushing the repository's base branch is refused.

`source_control_create_change_request` takes optional `headBranch` and `baseBranch`. If you leave them out, it works as before: the session branch goes into the repository's base branch.

```ts
source_control_push_branch({ branch: 'fix/split-out' });
source_control_create_change_request({ title: 'Split out', headBranch: 'fix/split-out', baseBranch: 'release/1.x' });
```

**Multi-repository tokens on self-hosted GitHub**

The self-hosted GitHub integration now creates one installation token scoped to every environment repository in the same installation, as the Mastra platform integration already does. Before this change, `GH_TOKEN` in the sandbox only covered the session's own repository.
