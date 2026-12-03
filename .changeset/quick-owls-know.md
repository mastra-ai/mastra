---
'mastra': minor
---

Added `mastra init --knowledge`, which sets up local Knowledge (alpha) so your agent can save and search notes across chats.

In an existing project, it shows the lines it will add and asks before changing your files. Pass `--yes` to apply them without asking. When part of your config can't be edited safely, it prints the code to add instead. Studio's Knowledge page now shows this command when Knowledge isn't set up yet.

```bash
npx mastra init --knowledge
```
