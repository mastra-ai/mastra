# @mastra/sahara

Sahara sandbox provider for [Mastra](https://mastra.ai) workspaces.

Implements the `WorkspaceSandbox` interface on a [Sahara](https://sahara.sh) install. Each sandbox is a Firecracker microVM with its own disk, network and processes. The provider brings its own process manager and a native `WorkspaceFilesystem`. `stop()` pauses the sandbox with its memory and running processes kept, and the next call resumes it where it was. Checkpoints keep memory and processes, and a new sandbox can go on from one. Buckets of S3 and Google Cloud Storage can be mounted into a sandbox, and a port can be opened at a public web address.

## Installation

```bash
npm install @mastra/sahara
```

## Usage

```typescript
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { SaharaSandbox } from '@mastra/sahara';

// SAHARA_API and SAHARA_API_TOKEN name the install.
const sandbox = new SaharaSandbox({ id: 'project-42' });
const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

const agent = new Agent({
  id: 'coder',
  name: 'Coder',
  instructions: 'You write and run code in the workspace.',
  model: 'anthropic/claude-sonnet-4-5',
  workspace,
});

const answer = await agent.generate('Write a web server on port 3000 and start it.');
console.log(answer.text);

// Pause the sandbox: memory, disk and processes are kept for the next session.
await sandbox._stop();
```

### Tests

`pnpm test:unit` runs the unit tests against an in-memory install. `pnpm test` runs Mastra's sandbox and filesystem conformance suites and the provider's own integration tests against a real install named by `SAHARA_API` and `SAHARA_API_TOKEN`. Set `SAHARA_MOUNT_S3_BUCKET`, `SAHARA_MOUNT_S3_REGION`, `SAHARA_MOUNT_S3_PREFIX` and the keys `SAHARA_MOUNT_S3_ACCESS_KEY_ID`, `SAHARA_MOUNT_S3_SECRET_ACCESS_KEY` and `SAHARA_MOUNT_S3_SESSION_TOKEN` to run the mount tests against an S3 bucket.

## Documentation

- [Sahara integration guide](https://mastra.ai/integrations/sandboxes/sahara)
- [Workspace documentation](https://mastra.ai/docs/mastra-platform/workspaces)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/workspaces/sahara/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
