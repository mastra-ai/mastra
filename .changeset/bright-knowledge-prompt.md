---
'mastra': minor
---

Added Knowledge (alpha) to the `create-mastra` and `mastra create` optional features prompt, next to Observability. Choosing it sets up local Knowledge in the starter so the agent can save and search notes across chats. `--knowledge` turns it on, and the prompt is skipped when you also pass a project name and `--llm`.

```bash
npx create-mastra@latest my-app --llm openai --knowledge
```
