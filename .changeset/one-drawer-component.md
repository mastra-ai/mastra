---
'@mastra/playground-ui': minor
---

Unified every drawer into one component. A drawer from the left or right is now always the panel floating off the page edges that the trace, log and score drawers use; top and bottom drawers stay sheets attached to their edge. Before, `Drawer`, `DataPanel` and `SideDialog` each drew a side drawer their own way: flush to the edge, inset with different gaps and fills, or full height with a chevron outside its edge.

**Breaking changes**

- `SideDialog` is removed. Use `Drawer` with `DataPanel` parts for the header and body.
- `DataDetailsPanel` is removed. Use `DataPanel`.
- `DataPanel` no longer opens as a drawer: its `open`, `onClose`, `size`, `width`, `depth` and `variant` props are removed. It's the card docked beside the page; in a drawer, put its parts in `DrawerContent`.
- `Drawer` drops `variant` and `overlay`: a modal drawer has a backdrop, `modal={false}` has none and leaves the page usable. `size` moves to `DrawerContent` and takes `md` (36rem), `half`, `wide` or `full`, with `width` for a custom CSS width and `depth` for stacked sibling drawers.
- `DrawerPortal`, `DrawerBackdrop`, `DrawerViewport`, `DrawerPopup` and `DrawerInteractive` are no longer exported. `DrawerContent` renders them, so every drawer looks the same.

```tsx
// Before
<DataPanel open={open} onClose={close} title="Log" depth={2}>
  <DataPanel.Header>…</DataPanel.Header>
</DataPanel>

<SideDialog isOpen={open} onClose={close} dialogTitle="Add skill" dialogDescription="…">
  <SideDialog.Top>…</SideDialog.Top>
</SideDialog>

// After
<Drawer side="right" open={open} onOpenChange={next => !next && close()}>
  <DrawerContent aria-label="Log" depth={2} showCloseButton={false}>
    <DataPanel.Header>…</DataPanel.Header>
  </DrawerContent>
</Drawer>
```
