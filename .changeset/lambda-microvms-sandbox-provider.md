---
'@mastra/lambda-microvms': minor
---

Added `@mastra/lambda-microvms`, a workspace sandbox provider for [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html). `LambdaMicrovmSandbox` runs commands with streaming output and time limits, background processes with stdin, and file operations in a MicroVM. `stop()` suspends the VM with its memory and disk, the next `start()` resumes it, and `destroy()` terminates it. The same `id` finds the same VM again: pass your Mastra `storage` and every process on that database finds it.

The VM's image runs a small server that ships in the package as `@mastra/lambda-microvms/sandboxd`. The integration guide shows how to build the image.

For files that outlast the VM, `volumes` mounts [Amazon S3 Files](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html) file systems on every start and resume. Workspace `mounts` for S3, Google Cloud Storage and Azure Blob Storage work as they do with `@mastra/e2b`.

```typescript
import { Workspace } from '@mastra/core/workspace';
import { LambdaMicrovmSandbox } from '@mastra/lambda-microvms';
import { LibSQLStore } from '@mastra/libsql';

const storage = new LibSQLStore({ id: 'mastra-storage', url: 'file:./mastra.db' }); // also passed to new Mastra({ storage })

const sandbox = new LambdaMicrovmSandbox({
  id: 'my-project',
  image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:my-sandbox-image',
  storage,
});

const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```
