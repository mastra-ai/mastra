---
'@mastra/playground-ui': minor
---

Added `ProgressStatus`, a status for long waits such as provisioning, deploying or running an experiment, to use in place of a disabled busy button. It says what is happening in one or more sentences that roll from one to the next with a blur, shimmers while the work runs, and is announced to screen readers as it changes. By default it is a compact, non-interactive pill the size of a button; `appearance="inline"` takes the typography of where it is placed, for a status line, a card row or a description.

```tsx
import { ProgressStatus } from '@mastra/playground-ui/components/ProgressStatus';

// Sentences shown in order, every 3 seconds, holding on the last (or `order="loop"` / `order="shuffle"`)
<ProgressStatus messages={['Creating a database…', 'Applying migrations…', 'Almost there…']} />

// One sentence from real progress: it rolls whenever it changes
<ProgressStatus messages={deploy.statusText} />
```

`RollingText` is the motion on its own: text that rolls to its new words whenever they change. Factory's activity lines, status line and board card status, and the experiment run screen, now use it.

**Removed**

- `RotatingText`: use `<ProgressStatus appearance="inline" messages={messages} order="shuffle" icon={false} />`.
