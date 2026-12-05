---
'@mastra/playground-ui': minor
---

Added `revealMarkupOnActiveLine` to `MarkdownEditor`. The line holding the caret, or every line a selection touches, now shows its markdown (`## `, `> `, `- `) while the other lines stay rendered. It is on by default. Pass `false` to keep every line rendered:

```tsx
<MarkdownEditor value={value} onChange={setValue} revealMarkupOnActiveLine={false} />
```

Headings in `MarkdownEditor` now use the same sizes as `MarkdownRenderer`, and headings in both use a wider cut of the display font, so a heading reads as one before you look at its size. The `DocumentEditor` title is one step larger, so it stays above the document's own `#` headings. The highlighted item in editor suggestion menus (slash commands, variables, files) has a stronger fill, so the item Enter picks is easy to see in light and dark themes. Long suggestion lists now scroll like the other menus, and the arrow keys keep the highlighted item in view. The "Type / for blocks" cue is flatter, shows a hover fill when you point at it, and draws its `/` as a centred slash.

Editor suggestion menus in `MarkdownEditor` and `CodeEditor` now open in a `Popover`. Near the bottom or side of the window they flip above the text or shift to stay on screen, and typing stays in the editor while they are open. `MarkdownEditor` no longer clips the caret or selection at its left edge. `CodeEditor` no longer hides content past its height: give it a fixed height to scroll inside it, or `overflow-auto` with a `max-h-*` class.

Tab in `MarkdownEditor` now only indents where indentation means something. In a list item it nests the item under the one above, and Shift-Tab moves it back out. In fenced code it inserts indentation, but only when every selected line is inside the fence. Anywhere else, and in a read-only editor, Tab moves focus on, so it no longer turns a paragraph, heading or quote into an indented code block. Text that is already an indented code block renders as a code block, like a fenced one. The default `MarkdownEditor` field no longer changes its border on focus; the caret shows where you are typing.
