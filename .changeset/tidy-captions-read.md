---
'@mastra/playground-ui': patch
---

Improved how markdown reads at `size="caption"`: headings, tables, code blocks and gaps now follow the smaller text instead of keeping their chat size. A Factory card description no longer shows a heading or a table larger than the text around it. Paragraphs and lists in a folded thought are now spaced the same.

Also fixed two looks of fenced code:

- In a plan, code no longer has a grey band behind each line, and inline code has the same tint as in a chat.
- In `MarkdownEditor`, a code block has the same size, tint, corners and inset as in `MarkdownRenderer`.

Text at the default size is unchanged.
