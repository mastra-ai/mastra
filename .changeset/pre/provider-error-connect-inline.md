---
'@mastra/playground-ui': patch
'mastra': patch
---

Improved the "Provider sign-in required" error in Factory chats. You can now sign in to the provider or add an API key right from the error, then continue the run. When the Factory started the session itself, the error links to the model routing settings instead of saying that "Factory needs to reconnect".
