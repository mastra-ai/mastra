---
'@mastra/playground-ui': minor
---

`playground-ui/button-loading` now also reports a button without `loading` whose label switches to a progress word on the state it is disabled by. Pass `loading` and keep the label.

```tsx
// Reported
<Button disabled={save.isPending}>{save.isPending ? 'Saving…' : 'Save'}</Button>

// Use instead
<Button loading={save.isPending}>Save</Button>
```
