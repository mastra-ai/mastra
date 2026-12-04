---
'@mastra/playground-ui': minor
---

Added `VideoPlayer` to the design system: a video with play and pause, a scrubber, elapsed and total time, a playback speed button, mute and full screen. It shows a spinner while the video loads or buffers, and an error with a Retry button when it can't load. Focused, it takes Space or K to play and pause, the arrow keys to seek five seconds, M to mute and F for full screen.

```tsx
import { VideoPlayer } from '@mastra/playground-ui/components/VideoPlayer';

<VideoPlayer src={recordingUrl} aria-label="Session recording" crossOrigin="use-credentials" />;
```

Also added `formatTimecode` to `@mastra/playground-ui/utils/duration`, which formats a media position as `1:05`, or `1:02:05` from an hour up.
