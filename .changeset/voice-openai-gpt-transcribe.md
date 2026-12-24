---
'@mastra/voice-openai': minor
---

`OpenAIVoice` now transcribes with `gpt-transcribe` by default. OpenAI shuts down the previous default, `whisper-1`, on February 26, 2027.

`listen(audio, { language: 'en' })` keeps working with the new default.

`gpt-transcribe` doesn't support the `verbose_json`, `srt`, or `vtt` response formats. If you use them, select `whisper-1` until it shuts down:

```ts
const voice = new OpenAIVoice({
  listeningModel: { name: 'whisper-1' },
});
```
