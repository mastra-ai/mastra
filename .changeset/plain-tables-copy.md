---
'@mastra/playground-ui': minor
---

Improved text in chats. Studio, Factory and Agent Builder now draw it with one component, `MessageProse`, and `Message` owns the space around it: 12px between a text and the tool row, card or text next to it. Studio used to set them edge to edge.

- **Tables:** every table can be copied as markdown or downloaded as CSV, in any chat, card or description, except in a `MarkdownDiff` and in Studio's working memory card, which copies as a whole. The two buttons show on hover or keyboard focus without taking a line of their own. On touch, they stay visible below the table. While a reply streams, a table gets them once the text after it has started.
- **Sub-agent cards:** `[[references]]` to Knowledge pages in a sub-agent's text are now links, like in the reply around it. A `KnowledgeLinksProvider` without `refHref` now shows them as written, brackets included.
- **Links:** external links in Agent Builder open in a new tab instead of a popup window.

Added `MessageProse` at `@mastra/playground-ui/domains/chat/messages/renderers/message-prose`, and the types `MarkdownComponents` and `MarkdownElementProps` to write the `components` of `MarkdownRenderer`.

**Migration**

- `MarkdownRenderer` and `MessageText` no longer take `tableActions` and `externalLinkTarget`. Remove them: table buttons are always there, and external links open in a new tab. The `MarkdownExternalLinkTarget` type is gone too.
- `MarkdownRenderer`, `MarkdownDiff` and `ReasoningText` no longer take `className`. Put it on an element around them. Inside an assistant `Message`, drop the margin: the message sets it.

```tsx
// Before
<MarkdownRenderer className="mt-4" tableActions externalLinkTarget="tab">
  {text}
</MarkdownRenderer>

// After
<div className="mt-4">
  <MarkdownRenderer>{text}</MarkdownRenderer>
</div>
```
