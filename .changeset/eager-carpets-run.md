---
'@mastra/playground-ui': minor
---

Added agent chat options for how a reply draws its activity. Each is independent, and leaving it out keeps today's look:

- `hideMemoryActivity` stops the chat from drawing Observational Memory markers (such as "Buffering observations") and the `current-time` signal, along with the dashed outline around memory activity. Memory still runs and every message is still stored.
- `contextSignals: 'with-tools'` draws context signals, such as knowledge scopes, as the first rows of the reply they lead into, beside its tool calls. Their text opens inside the row with its own copy, and the reply keeps one copy for the answer.
- `toolActivity` sets how runs of tool calls fold: `collapses` (`false` keeps every call its own row), `collapseFrom` (how many calls fold, 3 by default) and `summary` (`'count'`, "3 steps", or `'words'`, "Using Slack" while a call runs, then "Used Slack, ran code"). `toolSource` names the integration a call comes from.
- `activityAppearance: 'inline'` draws tool calls, groups and signals as text lines whose label lifts on hover. `ActivityAppearanceProvider` sets that default for any `Activity` below it; tool approval prompts stay rows.
- The chat's `transcriptAnnotations` and `composerAnnotations` slots replace the annotation components. `TranscriptQuotes` and `ComposerQuotes` from `domains/managed-agents/quotes` fill them: selecting text offers Add to chat and Copy, and each quote waits in the composer on its own line with its comment.

`SignalActivity` takes `copyable`, `AnnotationMarkers` takes a `noun`, and Factory's `ActivityFold` takes `calm`: a line that stays still while its words change. It is shorthand for `glyph={false}`, `rollChangedPart`, `betweenCalls="latest-call"` and `disclosure="hover"`, and any of those set on its own wins.
