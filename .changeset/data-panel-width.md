---
'@mastra/playground-ui': minor
---

Added a `width` prop to `DataPanel` and `TracePanel.Frame`, for a drawer that needs a set width rather than one of the `size` presets. It takes any CSS width; the drawer still never grows past the screen, and changing it while open animates the drawer.

```tsx
<DataPanel open={open} onClose={onClose} title="Trace" width={spanOpen ? 'max(50%, 86rem)' : '56rem'}>
  …
</DataPanel>
```

`useTracesExplorerPanel()` now returns the trace drawer's `width` instead of `size`.

```diff
- const { size } = useTracesExplorerPanel();
- <TracePanel.Frame {...props} size={size} />
+ const { width } = useTracesExplorerPanel();
+ <TracePanel.Frame {...props} width={width} />
```
