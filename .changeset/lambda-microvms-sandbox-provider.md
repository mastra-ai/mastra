---
'@mastra/lambda-microvms': minor
---

Added `@mastra/lambda-microvms`, a workspace sandbox provider for [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html). `LambdaMicrovmSandbox` runs commands with streaming output and time limits, background processes with stdin, and file operations in a MicroVM. `stop()` suspends the VM with its memory and disk, the next `start()` resumes it, and `destroy()` terminates it. Pass your Mastra `storage` and every process on it finds the same VM for the same `id`. Amazon S3 Files `volumes` and S3 workspace `mounts` keep files beyond the VM's lifetime.

```typescript
import { Workspace } from '@mastra/core/workspace';
import { LambdaMicrovmSandbox } from '@mastra/lambda-microvms';

const sandbox = new LambdaMicrovmSandbox({ id: 'my-project', image: '<MicroVM image ARN>', storage });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
```
