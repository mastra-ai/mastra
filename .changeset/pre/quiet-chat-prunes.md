---
'@mastra/playground-ui': minor
---

Removed chat UI components and hooks that no Mastra app used. Nothing changes on screen.

**Removed from `@mastra/playground-ui`**

- `ComposerToneLabel`, with its `ComposerTone` and `ComposerToneLabelProps` types and the `.composer-tone-label` styles
- `ComposerHeaderActions` and `ComposerHeaderActionsProps`. Put the row's buttons straight in `ComposerHeaderRow`
- `ThinkingLevelPicker` and `ThinkingLevelUnavailable`, with their props types. Use `ThinkingLevelRamp`, which takes `unavailableReason`
- `PlanFile` and `PlanFileProps`
- `ToolCallTime`
- `useMessageScroller`, `useMessageScrollerScrollable`, `useOptionalMessageScrollerScrollable` and `useMessageScrollerVisibility`. Use `useOptionalMessageScroller` and `useOptionalMessageScrollerVisibility`, which return `undefined` outside a `MessageScrollerProvider`

**Removed from `@mastra/playground-ui/domains`**

- `useChatThinking`. Use `useOptionalChatThinking`
- The `WorkspaceToolName` type from `domains/chat/tools/workspace-tool-constants`
- `resultBlock`, `truncate` and `stringify` from `domains/chat/transcript/components/transcript-shared`
