---
'@mastra/playground-ui': minor
---

Added `ProgressStatus` for setup screens that wait on a long setup (provisioning a database, creating storage), to use in place of a disabled busy button. It is a compact, non-interactive pill the size of a button, with a spinner and a few words that roll from one step to the next with a blur and shimmer. Screen readers hear each step.

```tsx
import { ProgressStatus } from '@mastra/playground-ui/components/ProgressStatus';

// Steps shown in order, every 3 seconds, staying on the last
<ProgressStatus messages={['Setting up…', 'Creating storage…', 'Almost ready…']} />

// One step from real progress: it rolls whenever it changes
<ProgressStatus messages={deploy.step} />
```

Added `RollingText`, the motion on its own: text that rolls to its new words with a blur whenever they change, with an optional shimmer. `RotatingText` now rolls between its messages too, and Factory's activity lines and memory status use the same motion.
