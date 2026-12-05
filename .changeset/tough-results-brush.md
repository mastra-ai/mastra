---
'@mastra/playground-ui': minor
---

Added `revealMarkupOnActiveLine` to `MarkdownEditor`. The line holding the caret, or every line a selection touches, now shows its markdown (`## `, `> `, `- `) while the other lines stay rendered. It is on by default. Pass `false` to keep every line rendered:

```tsx
<MarkdownEditor value={value} onChange={setValue} revealMarkupOnActiveLine={false} />
```

Headings in `MarkdownEditor` now use the same sizes as `MarkdownRenderer`, and headings in both use a wider cut of the display font, so a heading reads as one before you look at its size. The `DocumentEditor` title is one step larger, so it stays above the document's own `#` headings. The highlighted item in editor suggestion menus (slash commands, variables, files) has a stronger fill, so the item Enter picks is easy to see in light and dark themes. Long suggestion lists now scroll like the other menus, and the arrow keys keep the highlighted item in view. The "Type / for blocks" cue is flatter and shows a hover fill when you point at it.
