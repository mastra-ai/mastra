---
'@mastra/playground-ui': minor
---

Added the `playground-ui/disclosure-chevron` lint rule to the oxlint plugin and its `recommended` preset. It reports a chevron rotated or swapped by hand as its trigger opens, and points to `DisclosureChevron`.

```tsx
// Reported
<IconChevronDownMedium className={cn('transition-transform', open && 'rotate-180')} />
{expanded ? <IconChevronDownMedium /> : <IconChevronRightMedium />}

// Use instead
<DisclosureChevron />
<DisclosureChevron direction="right" />
```

`playground-ui/button-loading` now also reports a button without `loading` whose label switches to a progress word on the state it is disabled by, such as `disabled={save.isPending}` with `{save.isPending ? 'Saving…' : 'Save'}`. Pass `loading={save.isPending}` and keep the label.

The trace timeline, build history and tripwire details now use `DisclosureChevron`.
