---
'@mastra/playground-ui': minor
---

Removed chat UI props and variants that no Mastra app passed. Each part now draws the way its callers already used it, so nothing changes on screen.

**Removed from `@mastra/playground-ui`**

- `ComposerHeader`: `placement`. The header always overlays the top edge of the composer, as `placement="overlay"` did
- `ComposerHeaderRow`: the `success` tone
- `ComposerInput`: `variant`. It always grows with the draft up to `maxHeight` (default `13rem`). Drop `variant: 'inline'` from a `SessionComposer` input
- `ThreadRail`: `currentAnchorId`, `visibleMessageIds`, `onSelect`, `label`, `maxHeight` and `scrollAreaClassName`. The rail reads the current turn from the `MessageScrollerProvider` around it
- `MessageScrollerProvider`: `reachStartThreshold`, `scrollEdgeThreshold` and `scrollMargin`. The `scrollMargin` scroll option is removed too
- `TaskList`: `hideWhenComplete`, `scrollActiveIntoView` and `defaultOpen`. The list starts open, follows the active task and hides once every task is done
- `ToolApproval`: `status`, `labels`, `children` and `onAlwaysAllow`. It draws a pending call with its arguments; compose `ToolApprovalStatus` and `ToolApprovalActions` for anything else
- `ToolApprovalCard`: `autoFocus`
- `Plan`: `collapsedHeight`
- `ToolCallGroup`: `leading`
- `AskUser`: `footer`. `AskUserOptionItem`: `disabled`. `AskUserCustomAnswer`: `label` and `inputLabel`
- `ActivityLabel`: `wrap`. `ActivityHeadline`: `leading`, and the `ActivityLeading` part. `ActivityItem`: `collapsible`; an item folds when it has children
- `TokenBudgetDetail`: `projected`, and the hatched fill it drew

**Removed from `@mastra/playground-ui/domains`**

- `ActivityFold`: `glyph`, `rollChangedPart`, `betweenCalls` and `disclosure`. `calm` sets all of them
- `ComposerAttachment`: `onEdit`
- `MessageRow`: `readOnly` and `renderToolCard`. To draw a message read back, use `MessageRowView` with `readOnly` and your own `renderToolCard`, as the trace view does
- `CodeModeCalls`: `renderRow`, and the `CodeModeCalls.Row` part
- `ChannelThreadStart`: `channelName`, `channelUrl` and `authorName`. It names the platform the thread started on
- `SessionSurface`: `composerColumnClassName`
- `CardDescription`: `ownLabel`
- `useSidebarHeaderSlots`: `triggerClassName`
