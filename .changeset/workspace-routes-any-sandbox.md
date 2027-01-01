---
'@mastra/factory': minor
---

Added `buildWorkspaceRoutes`, which serves a session's files and changes from any sandbox. A host only says which workspace a request may read; listing, diffs and file reads are shared.

```ts
import { buildWorkspaceRoutes, workspaceSource } from '@mastra/factory/routes/fs';

const routes = buildWorkspaceRoutes({
  async open(c, workspacePath) {
    const thread = await findThread(c, workspacePath);
    if (!thread) return null;
    return workspaceSource({
      workspacePath,
      sandbox: thread.sandbox,
      layout: thread.layout,
      baseBranches: new Map([['acme/ledger', 'main']]),
    });
  },
});
```

The readers now take an opened workspace instead of a session, and dropped `Session` from their name:

```ts
// Before
await listSessionWorkspaceTree(session, path, deps);

// After
await listWorkspaceTree(await openSessionWorkspace(session, deps), path);
```

The same goes for `listWorkspaceFiles`, `listWorkspaceChanges` and `listWorkspacePatches`. `readSessionWorkspaceFile` is now `readWorkspaceTreeFile`.
