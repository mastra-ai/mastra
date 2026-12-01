---
'@mastra/voice-deepgram': patch
---

DeepgramVoice now honors the constructor request options it previously dropped. `listen()` sends `listeningModel.language` and `listeningModel.properties` (such as `smart_format`, `punctuate`, `diarize`), and `speak()` sends `speechModel.properties` (such as `encoding`, `sample_rate`, `bit_rate`). Language is read only from `listeningModel`; `speechModel.language` is not applied. Per-call options still take precedence over the constructor values.

Fixes #31868.
