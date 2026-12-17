---
'@mastra/playground-ui': minor
---

Restyled the sidebar and app frame.

- Added `LogoWithText`: the Mastra mark with the "mastra" letters, sized for a sidebar header. `mark` swaps in another mark.

  ```tsx
  <Sidebar.Header>
    <LogoWithText />
  </Sidebar.Header>
  ```

- Tightened the app frame's corners from 24px to 18px (`--studio-frame-radius` now defaults to `1.125rem`).
- Moved the sidebar header's search and collapse buttons 4px closer to the edge.
- Dimmed the chevron on sidebar rows that open a submenu, so it hints instead of competing with the label.
