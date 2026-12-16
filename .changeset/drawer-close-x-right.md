---
'@mastra/playground-ui': minor
---

Improved drawer close buttons: `DataPanel` and `SideDialog` drawers close with an X at the right end of the header, and arrows are left only for going back. Before, some closed with an X on the right and others with a ← on the left, which reads as "go back".

**Breaking changes**

- `DataPanel.CloseButton` is always an X. Its `icon`, `variant` and `className` props are removed; place it last in `DataPanel.HeaderActions`.
- `TraceThreadPanelView` takes `dismiss="close"` (an X on the right) instead of `closeLabel`; the default `dismiss="back"` keeps "Back to trace".

**Also**

- `DataPanel.BackButton` is new, for a panel that returns to the view it was opened from. It takes a required `label` naming where it goes.
- `SideDialog` closes with an X inside its top right corner instead of a double chevron outside its left edge, and its first row leaves room for it.
- `DrawerCloseButton` is new: the drawer's X for a hand-built `DrawerHeader`, the same one `DrawerContent` already renders.

```tsx
// Before
<DataPanel.Header>
  <DataPanel.CloseButton onClick={onClose} />
  <DataPanel.Heading>Log</DataPanel.Heading>
</DataPanel.Header>

// After
<DataPanel.Header>
  <DataPanel.Heading>Log</DataPanel.Heading>
  <DataPanel.HeaderActions>
    <DataPanel.CloseButton onClick={onClose} label="Close log" tooltip="Close log" />
  </DataPanel.HeaderActions>
</DataPanel.Header>
```
