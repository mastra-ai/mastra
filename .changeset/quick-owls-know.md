---
'mastra': minor
---

Added local Knowledge (alpha) to project setup, so the starter agent can save and search notes across chats.

- `create-mastra` and `mastra create` offer Knowledge in the optional features prompt. `--knowledge` turns it on, and the prompt is skipped when you also pass a project name and `--llm`.
- `mastra init --knowledge` adds Knowledge to a project that's already set up. It shows the lines it will add and asks before changing your files. Pass `--yes` to apply them without asking. When part of your config can't be edited safely, it prints the code to add instead.
- Studio's Knowledge page shows the command to run when Knowledge isn't set up yet.

```bash
npx create-mastra@latest my-app --llm openai --knowledge

# In an existing project
npx mastra init --knowledge
```
