---
'@mastra/playground-ui': minor
---

Removed `SideDialog`. It was an older side panel with square corners and a close tab hanging off its left edge, and only four panels in Studio still used it. Use `Drawer`, which the rest of the design system already uses.

**Removed from `@mastra/playground-ui`**

- `SideDialog` and its parts, with the `@mastra/playground-ui/components/SideDialog` entry point
- The `SideDialogRootProps` type

**How to move to `Drawer`**

- `isOpen` and `onClose` become `open` and `onOpenChange`
- `dialogTitle` and `dialogDescription` become `DrawerTitle` and `DrawerDescription`, which are now visible
- `level` becomes `size`: `md`, `lg` or `xl`. A drawer opened inside another one stacks on its own
- `SideDialog.Content` becomes `DrawerBody`. Wrap it in `DrawerInteractive` to let people select its text
- Buttons from `SideDialog.Top` go in `DrawerFooter`
- `SideDialog.Nav` has no replacement: use two `Button`s
- `SideDialog.CodeSection` becomes `DataCodeSection`
- `variant="confirmation"` becomes `AlertDialog`

```tsx
// Before
<SideDialog dialogTitle="Add skill" dialogDescription="Describe it" isOpen={open} onClose={close}>
  <SideDialog.Top>
    <SideDialog.Heading>Add skill</SideDialog.Heading>
    <Button onClick={save}>Create</Button>
  </SideDialog.Top>
  <SideDialog.Content>…</SideDialog.Content>
</SideDialog>

// After
<Drawer
  side="right"
  variant="floating"
  overlay="visible"
  size="lg"
  open={open}
  onOpenChange={next => {
    if (!next) close();
  }}
>
  <DrawerContent>
    <DrawerHeader divided>
      <DrawerTitle>Add skill</DrawerTitle>
      <DrawerDescription>Describe it</DrawerDescription>
    </DrawerHeader>
    <DrawerInteractive render={<DrawerBody />}>…</DrawerInteractive>
    <DrawerFooter divided>
      <Button onClick={save}>Create</Button>
    </DrawerFooter>
  </DrawerContent>
</Drawer>
```
