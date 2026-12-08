---
'@mastra/code-sdk': patch
---

Fixed Factory sessions calling a failing first model again at the start of every run after a fallback. For one hour after a fallback, runs start on the model that took over. The first model then gets another try, so a session picked up the next day starts on it. A route of another pack, or a single model, always starts on its own first model.
