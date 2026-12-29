---
'@mastra/playground-ui': minor
---

Split the Factory session panel into separate cards: the card, the branch with its changes, and the phases it went through. The cards share the page's height. When a description expands, the first card scrolls and the ones under it stay on screen, docked, in the popover and on phones.

- **Phases:** `PhasesPanel` folds to one row with a bar for the time spent in each phase. `CardSessionFrame` shows it for every card that moved, so hosts get it without a change.
- **Changes:** `WorkspaceSection` is now one row: the branch, where it lands and a tile per changed file. Click it to open the diff, or its icon to copy the branch's name.
- **Popover:** `PopoverContent` takes `cards` for content made of cards with their own surface.

**Migration**

A `WorkspacePanelPage` now draws the cards under the first one with `panels`. `overview` no longer gets the workspace.

```tsx
// Before
const page = {
  subject,
  overview: workspace => <CardOverview workspace={workspace?.({ changeRequest })} />,
};

// After
const page = {
  subject,
  overview: () => <CardOverview />,
  panels: workspace => workspace?.({ repository: 'acme/ledger' }),
};
```

Removed `WorkspaceChangesCard`, `ChangeRequestBadge`, `WorkspaceChangeRequest`, `CardWorkspaceSlot` and `CardWorkspaceSlots`, and the `workspace` prop of `CardOverview`. A card's own pull request now shows with the card itself.
