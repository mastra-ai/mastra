---
'@mastra/react': patch
---

Factory hooks keep a session's data current while a draft session starts.

- The model picker keeps the models it showed while a new session's own model list loads, instead of locking. Switching to another existing session still waits for that session's own list.
- Binding a card to a session refreshes that session's card list, so the session page shows its card as soon as it opens.
