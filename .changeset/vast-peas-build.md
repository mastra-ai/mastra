---
'@mastra/playground-ui': minor
---

Made block types easier to find and change in `MarkdownEditor`.

- The `/` menu adds Text, Task list and Table, finds blocks by shorthand such as `/h2`, `/#`, `/todo` or `/hr`, and turns the line it starts into the picked block. After Escape it stays closed, so a path like `/home` stays text.
- The `/` menu and the Turn into list look like `DropdownMenu`, with an icon for each block. Every CodeMirror suggestion list, including `CodeEditor`'s `{{variable}}` suggestions, now uses the same menu rows.
- A focused, empty line shows "Type / for blocks". Clicking it opens the menu.
- Text no longer jumps sideways while you edit. Headings, quotes and bullets keep their markdown hidden even with the caret in them: Backspace at the start turns the line back into text, and Enter there opens a line above. Links stay folded to their text and show their URL in a small card, with Edit (⌘K) to change it.
- The selection toolbar adds Strikethrough (⌘⇧S, or Ctrl+Shift+S) and a Turn into list for headings, lists, tasks and quotes. On touch screens it opens below the selection, clear of the system copy menu.

`MarkdownEditor` takes `files`, a list of paths. Typing `@` suggests them, matched fuzzily, and inserts the picked one as inline code:

```tsx
<MarkdownEditor value={instructions} onChange={setInstructions} files={['SKILL.md', 'examples/table.md']} />
```

`SkillSimpleForm` now edits instructions in `MarkdownEditor` instead of a raw code editor, so Studio skill forms get the same editing as Factory. `SkillEditor`, `SkillEditorDialog` and `SkillSimpleForm` also take `files`, the skill's own file paths, for `@` suggestions in the instructions.
