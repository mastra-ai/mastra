---
'@mastra/platform': patch
---

Browser recording types now include `hls`, so `browsers.capabilities()` and `browsers.recordings()` results can report HLS recordings in `recording.formats` and `format`.

If your code handles every recording format exhaustively, add an `hls` case:

```ts
const labels: Record<PlatformBrowserRecording['format'], string> = {
  mp4: 'Video',
  rrweb: 'Session replay',
  hls: 'HLS stream',
};
```
