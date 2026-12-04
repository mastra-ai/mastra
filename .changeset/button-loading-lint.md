---
'@mastra/playground-ui': minor
---

Added the `playground-ui/button-loading` lint rule to the oxlint plugin and its `recommended` preset. It reports a `Spinner` or spinning icon inside a button and points to the button's `loading` prop.

```tsx
// Reported
<Button icon={save.isPending ? <Spinner /> : <IconCheck />} disabled={save.isPending}>Save</Button>

// Use instead
<Button icon={<IconCheck />} loading={save.isPending}>Save</Button>
```

`playground-ui/button-icon-prop` no longer tells you to move a loader to `icon`. `LogView.Refresh` now uses `loading` instead of spinning its own icon.
