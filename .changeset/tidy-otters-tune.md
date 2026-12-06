---
'@mastra/code-sdk': minor
---

Added two opt-in `createMastraCode` options for tuning long-running sessions. Defaults are unchanged.

`observationalMemory` tunes the built-in observational memory: a default observation threshold (used when `settings.json`, the session and Factory memory settings don't set one), end-of-turn buffering (`bufferOnIdle`), buffer activation and blocking for observation and reflection, and extractors (`extract`).

`workspaceToolMaxOutputTokens` raises or lowers the output cap (default 2,000 tokens) for `execute_command`, `get_process_output`, `kill_process`, `view` and `search_content` on the built-in workspace.

```ts
import { createMastraCode } from '@mastra/code-sdk';

const { session } = await createMastraCode({
  workspaceToolMaxOutputTokens: 6_000,
  observationalMemory: {
    observationThreshold: 150_000,
    observation: { bufferOnIdle: true, bufferActivation: 0.6, blockAfter: 1.3 },
  },
});
```
