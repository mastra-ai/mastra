---
'@mastra/playground-ui': patch
---

Fixed the sidebar header so the logo lines up with the nav icons and the title lines up with the nav labels. `Sidebar.Brand` and `Sidebar.Header`'s `collapsedLogo` now size an SVG logo to 20px themselves, and a size class on the logo no longer applies there. Drop it:

```tsx
// Before
<Sidebar.Brand logo={<LogoWithoutText className="size-6" />} title="Mastra" />

// After
<Sidebar.Brand logo={<LogoWithoutText />} title="Mastra" />
```
