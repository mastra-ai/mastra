---
'@mastra/voice-google-gemini-live': minor
---

Added support for the `gemini-3.8-live`, `gemini-3.8-live-extended-thinking` and `gemini-4-live` models, along with video input, non-blocking tools and thinking levels.

```ts
const voice = new GeminiLiveVoice({
  apiKey: process.env.GOOGLE_API_KEY,
  model: 'gemini-3.8-live',
  toolBehavior: { search: 'NON_BLOCKING' },
  toolResponseScheduling: { search: 'WHEN_IDLE' },
});

await voice.connect();
await voice.sendVideo(jpegFrame);
```

- `sendVideo()` sends a JPEG or PNG frame, or a still image.
- `toolBehavior` sets whether the model waits for a tool, and `toolResponseScheduling` sets how it handles the result. Both take one value for every tool or a map keyed by tool name.
- `thinkingConfig.thinkingLevel` sets how much the model reasons. `gemini-3.8-live-extended-thinking` requires it.
