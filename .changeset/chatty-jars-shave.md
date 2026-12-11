---
'@mastra/core': patch
---

Links resolve to newly created pages after deleting and recreating a scope. Large scope deletions check child pages in bounded batches. Retired scopes no longer count toward declaration changes. Scope deletion accepts an optional author, defaulting to host. Deletion removes all notes across pagination batches and clears stored outgoing links. Scope retirement emits a change event only after its transaction commits.
