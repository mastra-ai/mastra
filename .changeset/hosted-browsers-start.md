---
'@mastra/platform': minor
'@mastra/platform-workspace': patch
---

Added hosted browsers to `MastraPlatform` and `MastraProject`. `createBrowser()` returns a `PlatformBrowser` for the project, and `browsers` lists, ends, and reports on its browser sessions (CDP and live view URLs, activity, recordings, usage, capabilities).

```ts
const agent = new Agent({
  id: 'browser-agent',
  name: 'Browser agent',
  model: 'openai/gpt-4o-mini',
  browser: platform.createBrowser({ environmentId: 'env_123' }),
});

const sessions = await platform.browsers.list('env_123');
const { url } = await platform.browsers.liveView(sessions[0].id);
```

`@mastra/platform-workspace` now exports the `PlatformRequestOptions` type.
