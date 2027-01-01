---
'@mastra/playground-ui': minor
---

Added `RenamePopover`, a small popover that renames something where it is shown. The current name is selected, so typing replaces it. Enter or Done saves, and Done is available once the name has changed. Escape, or a click elsewhere, discards. If the save is refused, the popover stays open with the reason.

Wrap the name in a trigger, or open it from a menu with `open`, `onOpenChange` and `anchor`. `icon` puts an icon picker before the name.

```tsx
import { RenamePopover, RenamePopoverTrigger } from '@mastra/playground-ui/components/RenamePopover';

<RenamePopover name={name} label="Phase name" onRename={saveName}>
  <RenamePopoverTrigger>{name}</RenamePopoverTrigger>
</RenamePopover>;
```

`IconPickerTrigger` takes `variant="plain"` to show the icon without its tile, for an icon that sits in a line of text.

**Factory boards**

- Click a phase's icon or name on its column or list group to change it. `BoardContent` offers this when it gets `actions.editPhase`, which `useBoardContent` from `@mastra/react` passes for people who can edit the board.
- `FactoryBoardMenu` adds a menu to a board's sidebar row to rename it, change its icon or open its settings.
- `SessionNavRow` takes `rename` to rename a session in place instead of opening a dialog.
