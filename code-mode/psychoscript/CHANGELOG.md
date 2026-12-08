# @mastra/psychoscript

## 0.1.0-alpha.1

### Patch Changes

- Code Mode now tells the model to call tools as `tools.name(input)`, and to use `tools["name"](input)` only for a name that isn't a valid JavaScript identifier. Programs read more naturally and no longer quote every tool name. ([#32767](https://github.com/mastra-ai/mastra/pull/32767))

- Fixed a nested approval inside `execute` that needed two approvals. With a streaming model, the first `approveToolCall()` asked for the same approval again and the tool only ran on the second one. One approval now runs the nested call and continues the program, also when a supervisor approves a sub-agent's paused call. Fixes [#32731](https://github.com/mastra-ai/mastra/issues/32731). ([#32751](https://github.com/mastra-ai/mastra/pull/32751))

- Updated dependencies [[`0bb5a7b`](https://github.com/mastra-ai/mastra/commit/0bb5a7bec594f5061c6b94889641145a70da6283), [`775b68c`](https://github.com/mastra-ai/mastra/commit/775b68ced9b9ff7faae9a0699fedb4b629cbe827), [`b591ba5`](https://github.com/mastra-ai/mastra/commit/b591ba5849d950f917fa2bcb8e262b698bc4d86a), [`79e3ba4`](https://github.com/mastra-ai/mastra/commit/79e3ba4e563ae28bade0f2a02d88c4d74660146d), [`007a1b0`](https://github.com/mastra-ai/mastra/commit/007a1b0b07adb339fd56432792bd9d666541ea0f), [`24b3f40`](https://github.com/mastra-ai/mastra/commit/24b3f40a8d4bf6faedcdf76871aa8c3b58055099), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`55be849`](https://github.com/mastra-ai/mastra/commit/55be8494dd5dbbcc38c192bad4d8bad4434eac2b), [`5d154bc`](https://github.com/mastra-ai/mastra/commit/5d154bc6b3b9cc323b2890bcd7bbf76e5de1f145), [`f41b669`](https://github.com/mastra-ai/mastra/commit/f41b6698de2c7a2df2153e469617f2857925e3c2), [`3922edf`](https://github.com/mastra-ai/mastra/commit/3922edf1c4ae0747b260180f41fc55af8182fcb4), [`5dea390`](https://github.com/mastra-ai/mastra/commit/5dea39087e5355437e2eee965b23ba2c66463004), [`74ed8ec`](https://github.com/mastra-ai/mastra/commit/74ed8ecec16a589d2adcee19ca7f886e97fc0b8e)]:
  - @mastra/core@1.88.0-alpha.9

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
