---
'@mastra/playground-ui': patch
---

Chat now reads like the rest of the interface, and bold text and headings in replies stand out.

- Chat text uses the `body-sm` text role (13px, 20px line height), the size of table cells and field values: agent replies and other rendered markdown, user messages, the composer, question cards, plan cards, signal rows, generated UI text and knowledge cards. Text and tables in a reply now match.
- Bold text and markdown headings use `--font-weight-bold` (700), the weight `<Txt as="strong">` already uses, up from 550 for bold and 515 for headings, which sat too close to 465 body text to tell apart.
- Markdown headings take their text role's size and line height, and inline code renders with `InlineCode`.

The markdown editor matches the renderer.
