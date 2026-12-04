---
'@mastra/playground-ui': minor
---

Added the `playground-ui/button-loading` lint rule to the oxlint plugin and its `recommended` preset. It reports a `Spinner` or spinning icon inside a button, a label that changes with the button's own `loading`, and a button without `loading` whose label switches to a progress word ("Saving…") on the state it is disabled by. A button keeps its label while it loads: `loading` only adds the spinner.

```tsx
// Reported
<Button loading={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>
<Button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>

// Use instead
<Button loading={save.isPending}>Save</Button>
```

`playground-ui/button-icon-prop` no longer tells you to move a loader to `icon`. The workflow buttons and `LogView.Refresh` now keep their label and show loading like every other button.
