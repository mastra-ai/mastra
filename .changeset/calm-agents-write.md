---
'@mastra/playground-ui': patch
---

Fixed how a sub-agent's text shows inside its card in the chat. Tables, lists and code are now drawn like the rest of the conversation, and a half-written `**` no longer flashes while the sub-agent writes.

Improved long lists in streamed replies when `MarkdownRenderer` gets `remarkPlugins`, as every Studio reply does. Only the item being written renders again, not the whole list. A plugin now sees one list item at a time, so to change the list element itself, override `ul` or `ol` in `components`.
