---
'@mastra/voice-openai': patch
---

Fixed `OpenAIVoice` so it can be created with only a speech key or only a listening key, for example as the speech output of a `CompositeVoice`. The constructor now requires at least one key. Listening-only configurations report no speakers, and calling `speak()` or `listen()` without the corresponding key reports an error at call time.
