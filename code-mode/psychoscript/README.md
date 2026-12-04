# @mastra/psychoscript

Code Mode for Mastra agents on [psychoscript](https://psychoscript.com), a confined JavaScript interpreter that runs in the agent's process. The agent gets an `execute` tool: the model writes one program that calls the agent's tools. Programs are checkpointed, so nested tools can ask for approval or call `suspend()`, and a durable agent resumes a program after a restart.

Requires Node.js 24 or later.

## Installation

```bash
npm install @mastra/psychoscript
```

## Usage

```typescript
import { Agent } from '@mastra/core/agent';
import { PsychoscriptCodeModeProcessor } from '@mastra/psychoscript';

const agent = new Agent({
  id: 'support',
  name: 'support',
  instructions: 'You help customers with their orders.',
  model: 'openai/gpt-6.2-sol',
  tools: { getOrder, refund },
  inputProcessors: [new PsychoscriptCodeModeProcessor({ checkpointSecret: process.env.CODE_MODE_CHECKPOINT_SECRET! })],
});
```

`checkpointSecret` signs checkpoints. Use a random value of at least 16 characters, the same on every instance and across deploys.

Checkpoints go to Mastra's server cache. To resume after a restart or on another instance, configure a persistent cache (Redis, Valkey, or Convex).

A checkpoint is taken right after each nested call to a tool that may change something, so a restart doesn't repeat it, and at least every 5 seconds for read-only calls. Tools without MCP annotations count as mutating. Annotate read-only tools with `mcp: { annotations: { readOnlyHint: true } }` to skip those checkpoints.

## Documentation

- [Code Mode on psychoscript](https://mastra.ai/docs/agents/psychoscript-code-mode)
- [Reference](https://mastra.ai/reference/tools/psychoscript-code-mode)

## Changelog

See the [package changelog](https://github.com/mastra-ai/mastra/blob/main/code-mode/psychoscript/CHANGELOG.md).
