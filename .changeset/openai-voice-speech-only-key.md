---
'@mastra/voice-openai': patch
---

Fixed `OpenAIVoice` so it can be created with only a speech key or only a listening key, for example as the speech output of a `CompositeVoice`. The constructor now requires at least one key, and calling a method for an unconfigured direction reports the error at call time.
