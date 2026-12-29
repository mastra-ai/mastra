---
'@mastra/playground-ui': minor
---

Fixed how `MarkdownRenderer` draws a single newline. It now shows as a line break everywhere in a message, list items included. A list item used to join its lines, and a hard break in a paragraph used to leave an empty line.

Added `hardWrapped` for text cut at a column width, such as a README or a `SKILL.md`. A single newline then joins its two lines. Two spaces or a backslash before it still break them.

```tsx
<MarkdownRenderer hardWrapped>{readme}</MarkdownRenderer>
```

- **Files:** `WorkspaceMarkdownPreview`, and a skill read in a chat or on its page, no longer show lines chopped at 80 columns.
- **Skill previews:** the add-skill dialogs show the frontmatter of a `SKILL.md` as a code block instead of a large heading.
- **Spaces:** several spaces in a row in a paragraph now read as one, as they did in a list item. Inline code in a paragraph keeps them.

**Migration:** `KnowledgeLinkedMarkdown` no longer takes `keepLineBreaks`, and `remarkKeepLineBreaks` is gone. Remove them: `MarkdownRenderer` keeps line breaks on its own.
