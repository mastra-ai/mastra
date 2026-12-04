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

The trace timeline, build history and tripwire details now use `DisclosureChevron`.
