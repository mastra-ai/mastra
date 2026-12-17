---
'@mastra/playground-ui': minor
---

Signals, pinned Knowledge, notifications and skills now draw one shared line, `SignalLine`, so they look the same in every chat. Each reads at answer size, with plain-text facts such as a signal's mode (`snapshot`, `delta`) or a notification's status and pending count beside its name. Only what needs color to stand out, such as a notification's priority, stays a pill. Pinned Knowledge now matches the signals around it: same size, its mode in plain text, a neutral pin. Each line keeps its own body, such as pinned Knowledge's changed pages, a notification's link and a skill's instructions.

Build your own signal-style line with `SignalLine`:

```tsx
import { SignalLine } from '@mastra/playground-ui/components/ai/activity';
import { IconPin } from '@mastra/playground-ui/icons/central/IconPin';

<SignalLine
  icon={<IconPin aria-hidden />}
  label="Pinned knowledge updated"
  notes={['delta']}
  detail="+1 ~1"
  aria-label="Signal: Pinned knowledge updated"
>
  <p>Security review lens was added and Dispatch rules changed.</p>
</SignalLine>;
```
