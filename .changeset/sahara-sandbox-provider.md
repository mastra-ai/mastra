---
'@mastra/sahara': minor
---

Added `@mastra/sahara`, a workspace sandbox provider for [Sahara](https://sahara.sh). `SaharaSandbox` runs each sandbox as a Firecracker microVM on a Sahara install, with its own process manager and a native filesystem. `stop()` pauses the sandbox with its memory and running processes kept, and the next call resumes it. `snapshot()` keeps a checkpoint with memory and processes, and a new sandbox can go on from it. S3 and Google Cloud Storage buckets can be mounted, and `networking.getPortUrl()` opens a port at a public web address.

```typescript
import { Workspace } from '@mastra/core/workspace';
import { SaharaSandbox } from '@mastra/sahara';

const sandbox = new SaharaSandbox({ id: 'project-42' });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```
