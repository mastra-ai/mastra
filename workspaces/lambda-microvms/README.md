# @mastra/lambda-microvms

AWS Lambda MicroVMs sandbox provider for [Mastra](https://mastra.ai) workspaces.

Implements the `WorkspaceSandbox` interface with [AWS Lambda MicroVMs](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html). Each sandbox is one MicroVM: `stop()` suspends it with its memory and disk, and the next `start()` resumes it. Supports command execution with streaming output and time limits, background processes with stdin, file operations, [Amazon S3 Files](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html) volumes and S3 workspace mounts.

The VM's image runs `sandboxd`, a small server that ships in this package as `server/sandboxd.mjs`. The integration guide shows how to build the image.

## Installation

```bash
npm install @mastra/lambda-microvms
```

The example below also uses `@mastra/libsql`:

```bash
npm install @mastra/libsql
```

## Usage

```typescript
import { Workspace } from '@mastra/core/workspace';
import { LambdaMicrovmSandbox } from '@mastra/lambda-microvms';
import { LibSQLStore } from '@mastra/libsql';

// Your Mastra storage: every process on it finds the same VM for the same id.
const storage = new LibSQLStore({ id: 'mastra-storage', url: 'file:./mastra.db' });

const sandbox = new LambdaMicrovmSandbox({
  id: 'my-project',
  image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:my-sandbox-image',
  storage,
});

const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });
await workspace.init();

const result = await workspace.sandbox.executeCommand('echo', ['Hello!']);
console.log(result.stdout); // "Hello!"

// stop() suspends the VM; destroy() terminates it.
await sandbox.destroy();
```

## Documentation

- [Lambda MicroVMs integration guide](https://mastra.ai/integrations/sandboxes/lambda-microvms)
- [Sandboxes and filesystems](https://mastra.ai/docs/sandbox/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/workspaces/lambda-microvms/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
