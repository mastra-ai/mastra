---
'@mastra/voice-deepgram': patch
---

DeepgramVoice now honors the `language` and `properties` set on the constructor's `speechModel` and `listeningModel`, which previously were silently dropped. `speak()` sends `speechModel.properties` (such as `encoding`, `sample_rate`, `bit_rate`) and `listen()` sends `listeningModel.language` plus `listeningModel.properties` (such as `smart_format`, `punctuate`). Per-call options still take precedence over constructor values.

Fixes #31868.
