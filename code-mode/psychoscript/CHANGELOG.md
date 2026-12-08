# @mastra/psychoscript

## 0.1.0-alpha.0

### Minor Changes

- Added `@mastra/psychoscript`, Code Mode on the psychoscript interpreter. The agent gets an `execute` tool that runs a model-written JavaScript program calling its tools, in-process and without a sandbox. Requires Node.js 24 or later. ([#32457](https://github.com/mastra-ai/mastra/pull/32457))

  ```typescript
  import { Agent } from '@mastra/core/agent';
  import { PsychoscriptCodeModeProcessor } from '@mastra/psychoscript';

  const agent = new Agent({
    id: 'support',
    name: 'support',
    instructions: 'You help customers with their orders.',
    model: 'openai/gpt-6.2-sol',
    tools: { getOrder, refund },
    inputProcessors: [new PsychoscriptCodeModeProcessor()],
  });
  ```

  Programs are checkpointed to the server cache. Nested tools can ask for approval or call `suspend()`, and the program continues after the response. With a persistent cache (Redis, Valkey, or Convex), a durable agent resumes a program after a restart.

  See [Code Mode on psychoscript](https://mastra.ai/docs/agents/psychoscript-code-mode) for setup and known limits.

### Patch Changes

- Updated dependencies [[`6040967`](https://github.com/mastra-ai/mastra/commit/6040967f04e77ad9614b2dc23c736b70d1751eee), [`5cc43b1`](https://github.com/mastra-ai/mastra/commit/5cc43b155f9f11ed0f6d7b0fcd8a1e026407e9f1), [`b2e953f`](https://github.com/mastra-ai/mastra/commit/b2e953fd8be265797eea665a0fd3b247f9a84b15)]:
  - @mastra/core@1.88.0-alpha.5
