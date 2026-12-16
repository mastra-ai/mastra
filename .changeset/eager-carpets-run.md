---
'@mastra/playground-ui': minor
---

Standardized chat tool activity on the inline, worded line across agent chat, Factory transcripts, and Storybook. Agent chat keeps these options:

- `hideMemoryActivity` stops the chat from drawing Observational Memory markers (such as "Buffering observations") and the `current-time` signal, along with the dashed outline around memory activity. Memory still runs and every message is still stored.
- Context signals, such as knowledge scopes, always join the reply they lead into as the first rows beside its tool calls. Their text opens inside the row with its own copy, and the reply keeps one copy for the answer. In Factory transcripts, a context state signal ahead of a tool run joins that line and opens ahead of its calls.
- Tool calls always draw as one inline line that says what the running call is doing, then what the calls did in words, folding from `toolActivity.collapseFrom` calls (3 by default; context signals join without counting). `toolActivity.toolSource` names the integration a call comes from. The former `contextSignals`, `collapses`, `summary`, `activityAppearance` options, `ActivityAppearanceProvider`, and the `Activity` `appearance` prop are removed; `ToolCallGroup` is replaced by the same worded activity line.
- The chat's `transcriptAnnotations` and `composerAnnotations` slots replace the annotation components. `TranscriptQuotes` and `ComposerQuotes` from `domains/managed-agents/quotes` fill them: selecting text offers Add to chat and Copy, and each quote waits in the composer on its own line with its comment.

`SignalActivity` takes `copyable`, `AnnotationMarkers` takes a `noun`, and Factory's `ActivityFold` takes `calm`: a line that stays still while its words change. It is shorthand for `glyph={false}`, `rollChangedPart`, `betweenCalls="latest-call"` and `disclosure="hover"`, and any of those set on its own wins.
