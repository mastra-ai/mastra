# @mastra/lambda-microvms

AWS Lambda MicroVMs sandbox provider for Mastra workspaces. Each sandbox runs in one [Lambda MicroVM](https://docs.aws.amazon.com/lambda/latest/dg/lambda-microvms-guide.html), with commands, background processes with stdin, and the VM's own filesystem. `stop()` suspends the VM with its memory and disk, and the next `start()` resumes it.

## Installation

```bash
npm install @mastra/lambda-microvms
```

The example below keeps the sandbox's VM record in LibSQL, so it also needs `@mastra/libsql`:

```bash
npm install @mastra/libsql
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
  id: 'my-project', // the same id finds the same VM
  image: 'arn:aws:lambda:us-east-1:111122223333:microvm-image:my-sandbox-image',
  workingDirectory: '/workspace',
  storage,
});

export const agent = new Agent({
  id: 'my-agent',
  name: 'my-agent',
  model: 'anthropic/claude-sonnet-5-5',
  instructions: 'You are a helpful development assistant.',
  workspace: new Workspace({ sandbox, filesystem: sandbox.filesystem }),
});
```

Register the agent with your `Mastra` instance and the same storage, for example `new Mastra({ agents: { agent }, storage })`. `image` is the ARN of a MicroVM image that runs `sandboxd`, and `workingDirectory` must exist in it. The agent's commands run in `workingDirectory`, and its file tools resolve relative paths there.

### How it fits together

```mermaid
flowchart LR
  subgraph server["Mastra server"]
    W["Workspace"] --> S["LambdaMicrovmSandbox"]
    S --> R[("Mastra storage<br/>threadState: id → VM, endpoint")]
  end
  S -- "Run / Get / Suspend /<br/>Resume / Terminate" --> API["Lambda MicroVMs API"]
  S -- "HTTPS + endpoint token<br/>(CreateMicrovmAuthToken)" --> D
  subgraph vm["MicroVM (your image)"]
    D["sandboxd :8080<br/>commands, processes, files"]
    H["sandboxd :9000<br/>lifecycle hooks"]
    M["S3 Files volumes,<br/>S3 mounts"]
  end
  API -. "run, resume,<br/>suspend, terminate" .-> H
```

- **The sandbox** calls the Lambda MicroVMs API with the AWS SDK's default credential chain, and reaches the VM through its endpoint with a short-lived `CreateMicrovmAuthToken` token.
- **`sandboxd`** is a small dependency-free Node server that ships in this package as `server/sandboxd.mjs`. Your image runs it. It answers the lifecycle hooks and serves commands, processes and files.
- **Mastra storage** records which VM belongs to each sandbox `id`, in its `threadState` domain, so every process on the same database finds the same VM (LibSQL and Postgres keep that domain). Without `storage`, VMs are found within one process only. For a store Mastra's storage can't reach, pass a `registry`.

### Lifecycle

```mermaid
stateDiagram-v2
  direction LR
  [*] --> Running: start() → RunMicrovm
  Running --> Suspended: stop() → SuspendMicrovm, or 5 min idle
  Suspended --> Running: start() or next call → ResumeMicrovm
  Running --> [*]: destroy() → TerminateMicrovm
  Suspended --> [*]: destroy(), or AWS ends the VM
```

A VM lives at most 8 hours, suspended time included. When AWS ends it, its processes and local disk are gone, and the sandbox starts a new VM on its next call. Keep files that must outlast a VM on `volumes` ([Amazon S3 Files](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files.html)) or workspace `mounts` (S3 and S3-compatible buckets), which are mounted again at every start and resume. A workspace mount needs `s3fs` in the image: without it the mount is `unavailable`, the sandbox starts anyway, and what is written to that path goes to the VM's disk and is lost with the VM. Amazon Linux 2023 has no `s3fs` package: the guide's Workspace mounts section builds it from source in a separate `Dockerfile` stage.

### Options

| Option             | Default                                                        | Description                                                                                                                              |
| ------------------ | -------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `image`            | required                                                       | MicroVM image ARN. The image must run `sandboxd`.                                                                                        |
| `id`               | generated                                                      | Logical sandbox id. The same id finds the same VM.                                                                                       |
| `storage`          | this process's memory                                          | The app's Mastra storage, where the sandbox records its VM.                                                                              |
| `region`, `client` | AWS SDK defaults                                               | Where and how to call Lambda MicroVMs.                                                                                                   |
| `workingDirectory` | `/`                                                            | Where commands run and relative paths resolve. Must exist in the image.                                                                  |
| `timeout`          | 5 minutes                                                      | Default command time limit. At the limit `sandboxd` ends the processes in the command's session, unless the command's output has closed. |
| `idlePolicy`       | suspend after 300 s idle, keep while suspended, no auto-resume | Sent with every `RunMicrovm`.                                                                                                            |
| `executionRoleArn` | none                                                           | IAM role the VM runs with. Without it, commands get no role credentials, though they can read any `volumeCredentials`.                   |
| `volumes`          | none                                                           | S3 Files file systems to mount in the VM.                                                                                                |

The [integration guide](https://mastra.ai/integrations/sandboxes/lambda-microvms) describes every option, shows how to build the image, and gives the IAM permissions the provider needs.

## Documentation

- [Lambda MicroVMs integration guide](https://mastra.ai/integrations/sandboxes/lambda-microvms)
- [Sandboxes and filesystems](https://mastra.ai/docs/sandbox/overview)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/workspaces/lambda-microvms/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
