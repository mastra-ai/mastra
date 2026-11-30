---
'@mastra/playground-ui': minor
---

`MarkdownEditor` takes `variables`, a JSON schema: typing `{{` suggests them, and `{{name}}` placeholders are highlighted, like `CodeEditor`. `AlertDialog.Action` takes `variant="destructive"` for a delete or remove confirm, and the prompt block Delete confirm now uses the destructive button style.

```tsx
<MarkdownEditor
  value={text}
  onChange={setText}
  variables={{ type: 'object', properties: { customerName: { type: 'string' } } }}
/>

<AlertDialog.Action variant="destructive">Delete</AlertDialog.Action>
```
