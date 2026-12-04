# @mastra/lambda-microvms

AWS Lambda MicroVMs sandbox provider for Mastra workspaces. Each sandbox is one [Lambda MicroVM](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html), with commands, background processes with stdin, and the VM's own filesystem. `stop()` suspends the VM (memory and disk kept), the next `start()` resumes it, and `destroy()` terminates it.

The VM's image runs `sandboxd`, a small dependency-free Node server that ships in this package (`@mastra/lambda-microvms/sandboxd`). It answers the Lambda MicroVMs lifecycle hooks and serves the API the provider calls through the VM's endpoint.

## Installation

```bash
npm install @mastra/lambda-microvms @mastra/libsql
```

## Usage

```typescript
import { Agent } from '@mastra/core/agent';
import { Workspace } from '@mastra/core/workspace';
import { LambdaMicrovmSandbox } from '@mastra/lambda-microvms';
import { LibSQLStore } from '@mastra/libsql';

// The same storage you pass to `new Mastra({ storage })`.
export const storage = new LibSQLStore({ id: 'mastra-storage', url: 'file:./mastra.db' });

const sandbox = new LambdaMicrovmSandbox({
  id: 'my-project', // the same id finds the same VM, in every process on this storage
  image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:my-sandbox-image',
  region: 'us-east-1',
  workingDirectory: '/workspace',
  storage,
});

const workspace = new Workspace({ sandbox, filesystem: sandbox.filesystem });

export const agent = new Agent({
  id: 'my-agent',
  name: 'my-agent',
  model: 'anthropic/claude-sonnet-5-5',
  instructions: 'You are a helpful development assistant.',
  workspace,
});
```

Register the agent with your `Mastra` instance, with the same storage, for example `new Mastra({ agents: { agent }, storage })` in `src/mastra/index.ts`. The server runs only registered agents. The sandbox records its VM in the storage's `threadState` domain (LibSQL and Postgres keep it in the database). Without `storage`, VMs are found only within one process; for a store Mastra's storage can't reach, pass a `registry`.

`image` is the ARN of a Lambda MicroVM image that runs `sandboxd`, and `workingDirectory` must exist in it. The integration guide shows how to build one, which AWS permissions the provider needs, and covers the idle policy, command time limits, cleanup, and storage.

The agent's file tools resolve relative paths in `workingDirectory`, where its commands run. The provider calls AWS with the AWS SDK's default credential chain, and the VM reaches the internet through the image's egress connectors (`INTERNET_EGRESS` by default). On a host with no AWS role of its own, set `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY` (plus `AWS_SESSION_TOKEN` for temporary credentials) and `AWS_REGION` as environment variables rather than putting keys in code.

## Documentation

- [Lambda MicroVMs integration guide](https://mastra.ai/integrations/sandboxes/lambda-microvms)
- [Sandboxes and filesystems](https://mastra.ai/docs/sandbox/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/workspaces/lambda-microvms/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
