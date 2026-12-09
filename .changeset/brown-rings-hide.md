---
'@mastra/playground-ui': patch
---

Fixed text in table rows sitting higher than the rest of the row. Wherever `fonts.css` is imported, Commit Mono now uses ascent and descent overrides so monospace text (ids, hashes, durations) shares a baseline with Mona Sans body text at the same line height. Its total line height is unchanged, so inline code keeps its size. A truncated label in `Table.RowButton` is now centered in its cell instead of sitting about 3px high.
