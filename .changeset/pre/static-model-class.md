---
'@mastra/core': patch
---

Fixed agents failing with "Class constructor cannot be invoked without 'new'" when `model` is a class whose static members implement the AI SDK language model interface. Such a class now works when passed directly, returned from a model function, or listed as a fallback.
