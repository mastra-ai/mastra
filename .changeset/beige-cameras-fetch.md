---
'@mastra/playground-ui': patch
---

Factory sessions now list the nested tool calls of a Code Mode call inside its row, once the program finishes or while it waits on a nested call. A program waiting on a nested `ask_user` now shows the `ask_user` question card in Factory and Studio instead of a JSON form, and the picked answer resumes the program.
