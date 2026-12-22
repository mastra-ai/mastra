---
'@mastra/core': minor
---

Added an optional `getInstructionsAsync()` to workspace filesystems, for ones that only learn their root path after connecting. `Workspace.getInstructionsAsync()` waits for it, so the model gets the real path from its first step.

```ts
class RemoteFilesystem extends MastraFilesystem {
  async getInstructionsAsync() {
    const root = await this.resolveRoot();
    return `Files are stored at ${root}.`;
  }
}
```
