---
'@mastra/core': patch
---

Fixed "Score trace" on traces of Studio chat messages. Scorers got an empty question, so scorers like Answer Relevancy scored 0 with "the input is empty". Scorers now get the chat message as the question.
