# @mastra/psychoscript

Code Mode for Mastra agents on [psychoscript](https://psychoscript.com), a confined JavaScript interpreter that runs in the agent's process. The agent gets an `execute` tool: the model writes one program that calls the agent's tools. Programs are checkpointed, so nested tools can ask for approval or call `suspend()`, and a durable agent resumes a program after a restart.

Requires Node.js 22.13 or later.

## Installation

```bash
npm install @mastra/psychoscript
```

## Usage

```typescript
import { Agent } from '@mastra/core/agent';
import { PsychoscriptCodeModeProcessor } from '@mastra/psychoscript';
import { getOrder, refund } from './tools/orders';

const agent = new Agent({
  id: 'support',
  name: 'support',
  instructions: 'You help customers with their orders.',
  model: 'openai/gpt-6.2-sol',
  tools: { getOrder, refund },
  inputProcessors: [new PsychoscriptCodeModeProcessor()],
});
```

Checkpoints go to Mastra's server cache. To resume after a restart or on another instance, configure a persistent cache (Redis, Valkey, or Convex).

A checkpoint is taken right after each nested call to a tool that may change something, which makes a repeat after a restart unlikely: a crash before that checkpoint is saved still runs the call again. Read-only calls are checkpointed at least every 5 seconds. Tools without MCP annotations count as mutating. Annotate read-only tools with `mcp: { annotations: { readOnlyHint: true } }` to skip those checkpoints.

Nested calls run at least once: a restart can run a call again. Make tools with side effects idempotent.

For a tool that defines `toModelOutput`, a program receives what the model would see from a direct call, so it can't pass the model data the tool hides.

### Security

Programs run on [psychoscript](https://github.com/anomalyco/psychoscript), which confines them: no file, network, or process access, and no dynamic code. Its [security model](https://github.com/anomalyco/psychoscript#security-model) describes what it guarantees. Report a problem in the interpreter to that project.

With `isolation: 'worker'`, each program runs in a Node.js [worker thread](https://nodejs.org/api/worker_threads.html). Report a problem in worker threads to [Node.js](https://github.com/nodejs/node/security/policy).

For anything else in this package, email security@mastra.ai.

## Documentation

- [Code Mode on psychoscript](https://mastra.ai/docs/agents/code-mode-psychoscript)
- [Reference](https://mastra.ai/reference/tools/code-mode-psychoscript)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/code-mode/psychoscript/CHANGELOG.md) for version history and release notes.

## Support

We have an [open community Discord](https://discord.gg/mastra-ai). Come and say hello and let us know if you have any questions or need any help getting things running.
