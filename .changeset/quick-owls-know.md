---
'mastra': minor
---

Added `mastra init --knowledge`, which sets up local Knowledge (alpha) so your agent can save and search notes across chats.

In an existing project, it shows the lines it will add and asks before changing your files. Pass `--yes` to apply them without asking. Projects that have moved past the `mastra create` setup, such as ones on other storage, get the code to add printed instead. Studio's Knowledge page now shows this command when Knowledge isn't set up yet.

```bash
npx mastra init --knowledge
```
